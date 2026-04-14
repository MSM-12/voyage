// ═══════════════════════════════════════════════════════
// Intent Parser — Workers AI powered
// Classifies user messages and extracts context
// ═══════════════════════════════════════════════════════

export async function parseIntent(ai, message, history, existingContext) {
  // Short-circuit: detect greetings before hitting the AI at all
  const _msg = message.toLowerCase().trim();
  // Only treat as greeting if it's a SHORT greeting with no travel content
  const _hasTravelContent = /\b(trip|travel|plan|go|visit|flight|hotel|book|days?|budget|destination|itinerary|from|to\s+[a-z])/i.test(_msg);
  const _isGreeting = !_hasTravelContent && (
    /^(hi|hello|hey|howdy|hiya|greetings|good\s+(?:morning|afternoon|evening|day|night))\b/i.test(_msg) ||
    /^(hi|hello|hey|yo|sup|hola|namaste|thanks|thank you|ok|okay|cool|great|awesome|nice)\s*[!.,]*$/.test(_msg)
  ) && _msg.length < 30;
  if (_isGreeting) {
    return {
      intent: 'greeting',
      context: { ...(existingContext || {}) },
      editType: null,
      editDetails: null,
      dayNumber: null,
      needsMoreInfo: false,
      followUpQuestion: null
    };
  }

  // ── Fast path: run regex first, skip AI if confident ──
  // This avoids the ~1-3s LLM call for simple messages (context answers, clear destinations, etc.)
  const fastResult = fallbackParse(message, existingContext);
  if (_isFastPathConfident(fastResult, _msg, existingContext)) {
    return fastResult;
  }

  const nextMissing = getNextMissingField(existingContext);

  const systemPrompt = `You are a travel intent parser. Analyze the user message and extract structured data.

Return ONLY valid JSON (no markdown, no explanation) with this exact shape:
{
  "intent": "new_trip" | "edit_trip" | "follow_up" | "day_query" | "context_answer" | "ambiguous",
  "context": {
    "destination": string | null,
    "origin": string | null,
    "days": number | null,
    "travellers": number | null,
    "purpose": string | null,
    "groupType": "couple" | "family" | "solo" | "friends" | "corporate" | null,
    "budget": number | null,
    "dates": string | null,
    "hotelStyle": string | null,
    "dietary": string[] | null
  },
  "editType": "reschedule" | "change_hotel" | "add_activity" | "remove_activity" | "budget_change" | null,
  "editDetails": string | null,
  "dayNumber": number | null,
  "needsMoreInfo": boolean,
  "followUpQuestion": string | null
}

Existing context: ${JSON.stringify(existingContext)}
${nextMissing ? `The next missing field we need is: "${nextMissing}". If the user message is answering a question about ${nextMissing}, extract it into context.${nextMissing}.` : ''}

Rules:
- intent "greeting": user is saying hi/hello/hey/good morning/thanks/ok — respond warmly, do NOT treat as a destination or trip request
- intent "cancel": user wants to stop, reset, or start over — "cancel", "never mind", "forget it", "start over", "reset"
- intent "new_trip": user wants to plan a new trip or gives initial destination
- intent "edit_trip": user wants to change something in existing itinerary (hotel, flights, activities, budget). Examples: "show me a revised hotel price", "get me a cheaper hotel", "change the hotel", "update the budget", "revised hotel price", "different hotel", "upgrade the hotel", "find me a cheaper option"
- intent "follow_up": user asking a QUESTION about the existing plan — including weather, costs, activities on a specific day, or any factual question. Examples: "what's the weather on day 3?", "how much does day 2 cost?", "what are the restaurants on day 4?"
- intent "day_query": user wants to NAVIGATE to a day — "show me day 2", "switch to day 3", "go to day 5", "take me to day 1". This is for navigation only, NOT for questions.
- intent "context_answer": user is answering a question Atlas asked (e.g., providing budget, dates, number of travellers)
- intent "ambiguous": not enough info (e.g., "somewhere warm")
- IMPORTANT: If the message contains a question word (what, how, where, when, is, are, can, will) AND mentions a day number AND a topic (weather, cost, activities, hotel, food, restaurants, flights, price), use "follow_up" NOT "day_query". Example: "what restaurants are on day 3?" → follow_up. "show me day 3" → day_query.
- IMPORTANT: "show me a revised hotel price", "revised hotel", "different hotel price", "cheaper hotel", "new hotel" → intent "edit_trip", editType "change_hotel"
- When user gives multiple fields in one message, extract ALL of them: "Singapore 4 nights business trip" → destination:"Singapore", days:4, purpose:"business". "Goa trip with 4 friends from Mumbai" → destination:"Goa", travellers:4, purpose:"friends", origin:"Mumbai"
- origin: the city/airport the traveller is departing FROM — "from Mumbai", "flying from Delhi", "based in Bangalore", "I'm in Pune". Do NOT confuse origin with destination.
- Extract budget as pure number in INR (convert from k/lakh if needed: 1L=100000, 1k=1000)
- For dietary, return array: ["vegetarian", "no-pork"] etc
- followUpQuestion: what to ask if needsMoreInfo is true
- purpose values: honeymoon, business, family, solo, friends, adventure, cultural, medical
- A bare number like "2" or "3" as an answer to a travellers question means travellers=that number
- "just me", "solo", "alone", "only me", "myself" means travellers=1 and possibly purpose="solo"
- "couple" means travellers=2
- "N friends", "N colleagues", "N guys", "N mates" means travellers=N (and purpose="friends" if applicable)
- "me and my wife/husband/partner/girlfriend/boyfriend" means travellers=2
- "travelling with my partner/wife/spouse" means travellers=2
- "me and N friends/colleagues/others" means travellers=N+1 (speaker + N)
- "going solo", "travelling alone", "by myself" means travellers=1
- "can't spend more than X", "max budget X", "under X", "no more than X" → extract as budget=X`;

  const historyMessages = (history || []).slice(-6).map(h => ({
    role: h.role,
    content: h.content
  }));

  try {
    const result = await ai.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [
        { role: 'system', content: systemPrompt },
        ...historyMessages,
        { role: 'user', content: message }
      ],
      max_tokens: 512,
      temperature: 0.1
    });

    const text = result.response || '';

    // Extract JSON from response (handle cases where model adds extra text)
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON in response');

    const parsed = JSON.parse(jsonMatch[0]);

    // Merge with existing context (don't overwrite confirmed values with null)
    const mergedContext = {};
    const keys = ['destination', 'origin', 'days', 'travellers', 'purpose', 'groupType', 'budget', 'dates', 'hotelStyle', 'dietary'];
    for (const key of keys) {
      if (parsed.context?.[key] !== null && parsed.context?.[key] !== undefined) {
        mergedContext[key] = parsed.context[key];
      } else if (existingContext?.[key] !== undefined) {
        mergedContext[key] = existingContext[key];
      }
    }

    // Smart fill: if AI missed something that regex can catch, apply it
    const filled = smartContextFill(message, existingContext, mergedContext);
    // _parseSource removed (was debug instrumentation)

    return {
      intent: parsed.intent || 'ambiguous',
      context: filled,
      editType: parsed.editType || null,
      editDetails: parsed.editDetails || null,
      dayNumber: parsed.dayNumber || null,
      needsMoreInfo: parsed.needsMoreInfo || false,
      followUpQuestion: parsed.followUpQuestion || null
    };

  } catch (err) {
    // Fallback: basic keyword matching
    const fb = fallbackParse(message, existingContext);
    // _parseSource removed (was debug instrumentation)
    return fb;
  }
}

// ─── Smart Context Fill ────────────────────────────────
// After AI (or fallback), if a field is still missing and the message can fill it, do so.
// Uses the question-order to interpret bare answers unambiguously.
function smartContextFill(message, existingContext, parsedContext) {
  const msg = message.toLowerCase().trim();
  const result = { ...parsedContext };
  const nextMissing = getNextMissingField({ ...existingContext, ...result });

  // Validate destination — reject vague phrases the AI may have hallucinated
  if (result.destination && isVaguePhrase(result.destination)) {
    result.destination = existingContext.destination || null;
  }

  // If destination is still missing, try to extract from common patterns
  if (!result.destination) {
    // "need tokyo", "want bali", "thinking paris", "planning goa"
    let destMatch = msg.match(/\b(?:need|want|thinking|planning|considering|booking|fancy|craving)\s+([a-z][a-z\s]{1,25}?)(?:\s*[.,!?]|\s+(?:for|in|from|with|\d)|\s*$)/i);
    if (destMatch) {
      const candidate = destMatch[1].trim();
      if (!isVaguePhrase(candidate) && !NON_CITY.test(candidate)) {
        result.destination = candidate;
      }
    }
    // "let's do tokyo", "let's go tokyo", "just do tokyo"
    if (!result.destination) {
      destMatch = msg.match(/\b(?:let'?s\s+(?:do|go|try)|just\s+(?:do|fix|book|go))\s+([a-z][a-z\s]{1,25}?)(?:\s*[.,!?]|\s+(?:for|in|from|with|\d)|\s*$)/i);
      if (destMatch) {
        const candidate = destMatch[1].trim();
        if (!isVaguePhrase(candidate) && !NON_CITY.test(candidate)) {
          result.destination = candidate;
        }
      }
    }
    // Hinglish: "[city] jaana hai"
    if (!result.destination) {
      destMatch = msg.match(/\b([a-z][a-z\s]{1,25}?)\s+(?:jaana|jana|chalna|chalte|chalo|chalein|jate|jaate|jayenge|jaayenge|jaunga|jaungi|chal)\b/i);
      if (destMatch) {
        const candidate = destMatch[1].trim().replace(/\b(se|mein|ka|ki|ke|hai|hain|ko|mujhe|hum|humko)\b/gi, '').trim();
        if (candidate && !isVaguePhrase(candidate) && !NON_CITY.test(candidate)) {
          result.destination = candidate;
        }
      }
    }
    // Exclamation patterns: "omg japan!!!"
    if (!result.destination) {
      const cleaned = msg.replace(/[!?]+/g, '').replace(/\b(omg|yay|wow|oh|ooh|ahh|yaaas|woah|damn)\b/gi, '').trim();
      destMatch = cleaned.match(/^([a-z][a-z\s]{1,25}?)(?:\s+\d|\s+(?:for|in|from|with)|$)/i);
      if (destMatch) {
        const candidate = destMatch[1].trim();
        if (!isVaguePhrase(candidate) && !NON_CITY.test(candidate)) {
          result.destination = candidate;
        }
      }
    }
  }
  // Strip "from [city]" suffix that AI sometimes attaches to destination
  // "tokyo from mumbai" → destination:"tokyo", origin:"mumbai"
  if (result.destination) {
    const fromSuffix = result.destination.match(/^(.+?)\s+from\s+([a-z][a-z\s]{1,25})$/i);
    if (fromSuffix) {
      result.destination = fromSuffix[1].trim();
      if (!result.origin && !NON_CITY.test(fromSuffix[2]) && !isVaguePhrase(fromSuffix[2])) {
        result.origin = fromSuffix[2].trim();
      }
    }
  }
  // Strip "based in/out of" and similar prefixes from origin
  if (result.origin) {
    result.origin = result.origin
      .replace(/^(?:based\s+(?:in|out\s+of)|flying\s+from|departing\s+from|leaving\s+from|travelling\s+from|traveling\s+from|i'?m\s+from|i\s+am\s+from|i\s+live\s+in)\s+/i, '')
      .trim();
  }

  // "me and N X" always means N+1 — override whatever the AI said because it often misses the +1
  const meAndNOverride = msg.match(/\bme and (\d+)\s+(?:others?|friends?|colleagues?|people|mates?|guys|co-?workers?)\b/i);
  if (meAndNOverride) result.travellers = parseInt(meAndNOverride[1]) + 1;

  // Travellers — but respect question order for bare word numbers
  if (!result.travellers) {
    const t = extractTravellers(msg);
    if (t !== null) {
      const wordNums2 = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
      const isWordNum = Object.keys(wordNums2).some(w => new RegExp(`^\\s*${w}\\s*$`).test(msg.trim()));
      if (!isWordNum || nextMissing === 'travellers') {
        result.travellers = t;
        if (t === 1 && !result.purpose && /\b(solo|alone|just me|only me|myself|by myself)\b/.test(msg)) {
          result.purpose = 'solo';
        }
      }
    }
  }

  // Days — bare number or word number when days is next missing field OR dates+days asked together
  // Also accept bare number as days when nextMissing is 'dates' (grouped question covers both)
  if (!result.days && (nextMissing === 'days' || nextMissing === 'dates')) {
    const bare = parseBareNumber(msg, 1, 60);
    if (bare !== null && nextMissing === 'days') { result.days = bare; }
    const wordNums2 = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
    if (!result.days) {
      for (const [word, num] of Object.entries(wordNums2)) {
        if (new RegExp(`^\\s*${word}\\s*$`).test(msg.trim())) { result.days = num; break; }
      }
    }
  }

  // Budget — comprehensive extraction when AI missed it
  if (result.budget == null) {
    const b = extractBudget(msg, nextMissing);
    if (b !== null) result.budget = b;
  }

  // Purpose — keyword matching
  if (!result.purpose) {
    const purpose = extractPurpose(msg);
    if (purpose) result.purpose = purpose;
  }

  // Hotel style — keyword matching
  if (!result.hotelStyle) {
    const style = extractHotelStyle(msg);
    if (style) result.hotelStyle = style;
  }

  // Group type — couple/family/solo/friends/corporate
  if (!result.groupType) {
    const gt = extractGroupType(msg);
    if (gt) {
      result.groupType = gt;
      // Sync to purpose if purpose is unset
      if (!result.purpose) {
        const gtPurpose = { couple: 'leisure', family: 'family', solo: 'solo', friends: 'friends', corporate: 'business' };
        result.purpose = gtPurpose[gt] || gt;
      }
    }
  }

  // Origin — where flying from
  if (!result.origin) {
    const origin = extractOrigin(msg);
    if (origin && !NON_CITY.test(origin) && !isVaguePhrase(origin)) {
      result.origin = origin;
    } else if (nextMissing === 'origin') {
      // Bare city answer with no digits: "Mumbai" or "Bangalore"
      if (/^[a-z][a-z\s]{1,25}$/i.test(msg.trim()) && !/\d/.test(msg) &&
          !NON_CITY.test(msg.trim()) && !isVaguePhrase(msg.trim()) &&
          !/(plan|trip|hotel|days?|people|budget|holiday|vacation)/i.test(msg)) {
        result.origin = msg.trim();
      }
      // "City, budget" pattern — e.g. "Delhi, 2 lakhs" or "Mumbai, 1.5L"
      // Extract the leading city word even when a budget follows
      else {
        const leadingCity = msg.match(/^([a-z][a-z\s]{1,20}?)\s*[,;]\s*(?:₹|\d|rs\.?)/i);
        if (leadingCity) {
          const candidate = leadingCity[1].trim();
          if (!NON_CITY.test(candidate) && !isVaguePhrase(candidate) &&
              !/(plan|trip|hotel|days?|people|budget|holiday|vacation)/i.test(candidate)) {
            result.origin = candidate;
          }
        }
      }
    }
  }

  // Dates — capture date string; also mark "flexible / open / anytime" explicitly
  if (!result.dates) {
    if (/\b(flexible|open|anytime|no fixed|no specific|not fixed|whenever|any time|tbd)\b/i.test(msg)) {
      result.dates = 'flexible';
    } else {
      const dates = extractDates(msg);
      if (dates) result.dates = dates;
    }
  }

  // Days — infer from date range if days still missing (e.g. "May 10-15" → 5 days)
  if (!result.days && result.dates) {
    const inferred = _inferDaysFromDateRange(result.dates);
    if (inferred) result.days = inferred;
  }

  return result;
}

// ─── Infer days from a date range string ──────────────
// "May 10-15" → 5, "Nov 1 to 7" → 6, "April 15–20" → 5
function _inferDaysFromDateRange(datesStr) {
  if (!datesStr || datesStr === 'flexible') return null;
  // "Month D1-D2" or "Month D1 to D2"
  let m = datesStr.match(/[a-z]+\s+(\d{1,2})\s*[-–to]+\s*(\d{1,2})/i);
  if (m) {
    const diff = parseInt(m[2]) - parseInt(m[1]);
    if (diff > 0 && diff <= 60) return diff;
  }
  // "D1-D2 Month"
  m = datesStr.match(/(\d{1,2})\s*[-–to]+\s*(\d{1,2})\s+[a-z]+/i);
  if (m) {
    const diff = parseInt(m[2]) - parseInt(m[1]);
    if (diff > 0 && diff <= 60) return diff;
  }
  return null;
}

// ─── Field Extractors ──────────────────────────────────

function extractTravellers(msg) {
  // Bare number 1-20 (when no other interpretation fits)
  if (/^\d{1,2}$/.test(msg.trim())) {
    const n = parseInt(msg.trim());
    if (n >= 1 && n <= 20) return n;
  }
  // "just me", "solo", "alone", "only me", "myself", "by myself", "travelling alone", "going alone", "going solo"
  if (/\b(just me|only me|myself|by myself|travelling alone|going alone|going solo|i'?m alone|alone)\b/.test(msg)) return 1;
  if (/^\s*(solo|alone)\s*$/.test(msg)) return 1;
  // "the two of us", "two of us", "both of us", "couple"
  if (/\b(couple|just the two of us|the two of us|both of us)\b/.test(msg)) return 2;
  // "me and my [wife|husband|partner|girlfriend|boyfriend|fiancé|spouse]" → 2
  if (/\bme and (my |the )?(wife|husband|partner|girlfriend|boyfriend|fianc[eé]e?|spouse|missus|other half)\b/i.test(msg)) return 2;
  // "travelling/going with my [partner|wife|...]" → 2
  if (/\b(travelling|traveling|going|coming) with (my |the )?(wife|husband|partner|girlfriend|boyfriend|fianc[eé]e?|spouse)\b/i.test(msg)) return 2;
  // "me and [her|him|them]" → 2
  if (/\bme and (him|her|them)\b/i.test(msg)) return 2;
  // "me and a friend/colleague/buddy" → 2
  // Guard: don't infer 2 if message has plural "friends" (unknown group size)
  if (/\bme and (a |my )?(friend|colleague|buddy|mate|co-?worker)\b/i.test(msg) &&
      !/\bfriends\b/i.test(msg)) return 2;
  // Family member counting: "my mom dad and me and lil bro" → count distinct family member words
  const familyMembers = msg.match(/\b(mom|mum|mother|dad|father|brother|bro|sister|sis|wife|husband|partner|son|daughter|kid|child|grandpa|grandma|grandfather|grandmother|uncle|aunt|nephew|niece)\b/gi);
  if (familyMembers && /\b(me|myself|i)\b/i.test(msg)) {
    return new Set(familyMembers.map(m => m.toLowerCase())).size + 1; // +1 for the speaker
  }
  if (familyMembers && familyMembers.length >= 2) {
    return new Set(familyMembers.map(m => m.toLowerCase())).size;
  }
  // "me and N [others|friends|colleagues|...]" → N+1 (speaker + N)
  const meAndN = msg.match(/\bme and (\d+)\s+(?:others?|friends?|colleagues?|people|mates?|guys|co-?workers?)\b/i);
  if (meAndN) return parseInt(meAndN[1]) + 1;
  // "X people", "X persons", "X travellers", "X pax", "X of us", "X friends", "X colleagues", "group of X"
  // Also Hinglish: "X log", "X logon"
  const explicit = msg.match(/(\d+)\s*(?:people|persons?|travell?ers?|pax|guests?|of us|friends?|colleagues?|guys|mates?|log(?:on)?|logon)\b/);
  if (explicit) return parseInt(explicit[1]);
  const group = msg.match(/group of\s*(\d+)/i);
  if (group) return parseInt(group[1]);
  // Word numbers: "one", "two", "three"...
  const wordNums = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
  for (const [word, num] of Object.entries(wordNums)) {
    // Only match as travellers if the word appears alone or with traveller-related words
    if (new RegExp(`^\\s*${word}\\s*$`).test(msg)) return num;
    if (new RegExp(`\\b${word}\\s+(?:people|persons?|travell?ers?|pax|of us)\\b`).test(msg)) return num;
  }
  return null;
}

function extractBudget(msg, nextMissing) {
  // Strip commas so "50,000" → "50000" and "1,50,000" → "150000"
  const cleaned = msg.replace(/,/g, '').trim();

  function applyMultiplier(numStr, matchStr) {
    let val = parseFloat(numStr);
    const s = matchStr.toLowerCase();
    if (/lakhs?/i.test(s)) val *= 100000;
    else if (/\dl\b/i.test(s) && val < 1000) val *= 100000; // "1.5l", "3l" — digit followed by l
    else if (/l$/i.test(s) && val < 1000) val *= 100000; // "l" at end
    else if (/k\b/i.test(s) || /k$/i.test(s)) val *= 1000;
    return Math.round(val);
  }

  let m;

  // "budget is/of/around 50000", "budget 75k", "budget ₹2 lakh/lakhs"
  m = cleaned.match(/budget\s+(?:is\s+|of\s+|around\s+|about\s+)?(?:₹|rs\.?)?\s*(\d+(?:\.\d+)?)\s*(lakhs?|k|l)?/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // "₹50000", "rs 50000", "rs. 1 lakh/lakhs"
  m = cleaned.match(/(?:₹|rs\.?)\s*(\d+(?:\.\d+)?)\s*(lakhs?|k|l)?/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // Negative-constraint budget: "can't spend more than 50k", "no more than 2 lakh", "max 75000", "under 1 lakh", "within 50k"
  m = cleaned.match(/(?:can'?t spend|cannot spend|won'?t spend|no more than|not more than|max(?:imum)?|under|within|limit(?:ed to)?|up to)\s+(?:₹|rs\.?)?\s*(\d+(?:\.\d+)?)\s*(lakhs?|k|l)?/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // "about/around/roughly/approximately 60000" or "around 2 lakh/lakhs"
  m = cleaned.match(/(?:about|around|roughly|approximately|~)\s*(?:₹|rs\.?)?\s*(\d+(?:\.\d+)?)\s*(lakhs?|k|l)?/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // "2 lakh", "1.5 lakh", "5 lakhs", "3l"
  m = cleaned.match(/(\d+(?:\.\d+)?)\s*(lakhs?|l)\b/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // "k" suffix anywhere in message: "75k", "100k" — must be a standalone token
  m = cleaned.match(/\b(\d+(?:\.\d+)?)\s*k\b/i);
  if (m) return applyMultiplier(m[1], m[0]);

  // Bare large number (4-7 digits) — only when budget is what we're waiting on
  if (nextMissing === 'budget') {
    m = cleaned.match(/^(\d{4,7})$/);
    if (m) return parseInt(m[1]);
  }

  return null;
}

function extractPurpose(msg) {
  if (/\bhoneymoon\b/.test(msg)) return 'honeymoon';
  if (/\b(business|work trip|work travel|corporate)\b/.test(msg)) return 'business';
  if (/\b(family|with (?:my |the )?family|family trip)\b/.test(msg)) return 'family';
  if (/\b(friends|with friends|friend trip|bachelorette|bachelor)\b/.test(msg)) return 'friends';
  if (/\b(adventure|trekking|hiking|backpacking)\b/.test(msg)) return 'adventure';
  if (/\b(cultural|heritage|history|museum)\b/.test(msg)) return 'cultural';
  if (/\b(medical|treatment|hospital)\b/.test(msg)) return 'medical';
  if (/\b(solo|alone|by myself|travelling solo)\b/.test(msg)) return 'solo';
  if (/\b(leisure|relaxation|relaxing|getaway|chill|fun|recreational)\b/.test(msg)) return 'leisure';
  return null;
}

function extractGroupType(msg) {
  if (/\b(honeymoon|anniversary|just the two of us|couple|romantic)\b/i.test(msg)) return 'couple';
  if (/\b(family with kids|kids|children|with my (kids|children|son|daughter)|family trip)\b/i.test(msg)) return 'family';
  if (/\b(solo|alone|just me|by myself|myself)\b/i.test(msg)) return 'solo';
  if (/\b(friends|boys trip|girls trip|bachelorette|bachelor|squad|gang|crew|buddies)\b/i.test(msg)) return 'friends';
  if (/\b(corporate|team|colleagues|office|offsite|work trip|business trip)\b/i.test(msg)) return 'corporate';
  if (/\b(family|parents|siblings|relatives)\b/i.test(msg)) return 'family';
  return null;
}

function extractHotelStyle(msg) {
  if (/\b(luxury|5[\s-]star|five[\s-]star|premium|high[\s-]end)\b/.test(msg)) return 'luxury';
  if (/\bboutique\b/.test(msg)) return 'boutique';
  if (/\b(resort|beach resort|mountain resort|spa resort)\b/.test(msg)) return 'resort';
  if (/\b(hostel|dorm)\b/.test(msg)) return 'hostel';
  if (/\b(mid[\s-]?range|midrange|moderate|standard)\b/.test(msg)) return 'midrange';
  // "budget" as hotel style only when used as a standalone answer or with hotel context — not "budget 3 lakh"
  if (/\b(budget hotel|cheap hotel|economy hotel|budget accommodation|budget stay|backpacker)\b/.test(msg)) return 'budget';
  if (/^(budget|cheap|affordable|economy)$/.test(msg.trim())) return 'budget';
  return null;
}

// Returns true if the string is a vague phrase, not a real destination
function isVaguePhrase(str) {
  if (!str) return true;
  if (str.length > 35) return true;
  // Contains vague descriptors
  if (/\b(somewhere|anywhere|a\s*place|something|special|nice|beautiful|warm|cold|good|great|amazing|perfect|wonderful|romantic|exotic|tropical|far\s*away|abroad|international|domestic|close|nearby|quiet|peaceful|relaxing|chill|vibes?|fun|cool|awesome|cheap|expensive)\b/i.test(str)) return true;
  // Contains travel/action verbs
  if (/\b(want|need|go|plan|travel|holiday|vacation|trip|visit)\b/i.test(str)) return true;
  // Contains question words (gibberish or questions, not destinations)
  if (/\b(what|where|when|how|why|who|which|is\s+this|are\s+you|do\s+you|dont|don't)\b/i.test(str)) return true;
  // Contains numbers mixed with words (not a city name)
  if (/\d+\s+\w+\s+\d+/.test(str)) return true;
  return false;
}

// Non-city strings that should never be stored as origin
const NON_CITY = /^(just\s*me|solo|alone|by\s*myself|myself|me\s*only|yes|no|ok|okay|sure|fine|ready|sounds?\s*good|great|perfect|thanks|thank\s*you|hi|hello|hey|honeymoon|business|family|friends|adventure|cultural|medical|leisure|couple|both\s*of\s*us|the\s*two\s*of\s*us|just\s*the\s*two|me\s*and|i\s*am|i'm|we\s*are|we're)\s*[!.,]*$/i;

function extractOrigin(msg) {
  // "flying/departing/leaving/travelling from [city]"
  let m = msg.match(/(?:flying|departing|leaving|travelling|traveling|starting|coming)\s+from\s+([a-z][a-z\s]{1,25}?)(?:\s+(?:to|for)\b|\s*[,.]|\s*$)/i);
  if (m) return m[1].trim();
  // "trip to X from [city]" or "going to X from [city]"
  m = msg.match(/(?:trip|going|travel|fly)\s+to\s+[a-z\s]+from\s+([a-z][a-z\s]{1,25}?)(?:\s+(?:for)\b|\s*[,.]|\s*$)/i);
  if (m) return m[1].trim();
  // "from [city]" standalone — guard against non-city words
  m = msg.match(/\bfrom\s+([a-z][a-z\s]{1,25}?)(?:\s+(?:to|for)\b|\s*[,.]|\s*$)/i);
  if (m) {
    const c = m[1].trim();
    if (!/(hotel|day\s?\d|morning|night|evening|mon|tue|wed|thu|fri|sat|sun|budget|rupee|lakh|thousand|the\s+trip|a\s+trip)/i.test(c)) return c;
  }
  // "based in/out of [city]"
  m = msg.match(/\bbased\s+(?:in|out\s+of)\s+([a-z][a-z\s]{1,25?})(?:\s*[,.]|\s*$)/i);
  if (m) return m[1].trim();
  // "I live in / I'm from [city]"
  m = msg.match(/\b(?:i\s+(?:live|stay|am\s+based)\s+in|i'?m\s+(?:from|in)|i\s+am\s+from)\s+([a-z][a-z\s]{1,25?})(?:\s*[,.]|\s*$)/i);
  if (m) return m[1].trim();
  // Hinglish: "[city] se" (from city)
  m = msg.match(/\b([a-z][a-z\s]{1,25}?)\s+se\s+(?:[a-z])/i);
  if (m) {
    const c = m[1].trim();
    if (!/(hotel|day|morning|night|budget|rupee|lakh)/i.test(c)) return c;
  }
  return null;
}

function extractDates(msg) {
  // "Nov 1-7", "November 1 to 7", "Dec 15-22", "January 5 to 12"
  const months = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const m = msg.match(new RegExp(`(${months})\\s*(\\d{1,2})\\s*(?:[-–]|to)\\s*((?:${months})\\s*)?(\\d{1,2})`, 'i'));
  if (m) return m[0].trim();
  // "15th to 22nd November", "15-22 Nov"
  const m2 = msg.match(/(\d{1,2})(?:st|nd|rd|th)?\s*(?:[-–]|to)\s*(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)/i);
  if (m2) return m2[0].trim();
  return null;
}

function parseBareNumber(msg, min, max) {
  if (/^\d{1,3}$/.test(msg.trim())) {
    const n = parseInt(msg.trim());
    if (n >= min && n <= max) return n;
  }
  return null;
}

// ─── Fallback Parser ───────────────────────────────────
function fallbackParse(message, existingContext = {}) {
  const msg = message.toLowerCase().trim();

  // Cancel detection — reset/abort before any logic
  if (/^(cancel|abort|stop|never\s*mind|forget\s*it|reset|start\s*over|clear|nope|nah)\s*[!.]*$/i.test(msg)) {
    return {
      intent: 'cancel',
      context: { ...(existingContext || {}) },
      editType: null, editDetails: null, dayNumber: null, needsMoreInfo: false, followUpQuestion: null
    };
  }

  // Greeting detection — only for short greetings without travel content
  const hasTravelWords = /\b(trip|travel|plan|planning|go|visit|flight|hotel|book|days?|budget|destination|itinerary|from\s+[a-z]|to\s+[a-z])/i.test(msg);
  const isGreeting = !hasTravelWords && msg.length < 30 && (
    /^(hi|hello|hey|howdy|hiya|greetings|good\s+(?:morning|afternoon|evening|day|night))\b/i.test(msg) ||
    /^(hi|hello|hey|yo|sup|hola|namaste|thanks|thank you|ok|okay|cool|great|awesome|nice)\s*[!.,]*$/.test(msg)
  );
  if (isGreeting) {
    return {
      intent: 'greeting',
      context: { ...existingContext },
      editType: null,
      editDetails: null,
      dayNumber: null,
      needsMoreInfo: false,
      followUpQuestion: null
    };
  }

  // Determine next missing field early — used in destination/origin extraction
  const nextMissing = getNextMissingField(existingContext);

  // Detect intent
  let intent = 'ambiguous';

  // Question-style messages with no planning keywords → follow_up
  // Use \s after question word to avoid matching contractions like "can't", "won't", "isn't"
  const isQuestion = /^(what|how|where|when|why|is|are|could|will|does|do|tell me|which)\b/.test(msg) ||
                     /^can\s/.test(msg); // "can" only when followed by space (not "can't")
  const hasQuestionMark = msg.includes('?');
  // "show me/give me" queries about trip info (not about editing) → follow_up
  const isShowQuery = /^(show me|give me)\b/.test(msg) && !/\b(revised|different|cheaper|pricier|upgrade|new hotel|another hotel|day \d)\b/.test(msg);
  const hasPlanningKeyword = /\b(plan|trip|itinerary|book|visit|travel|go to|holiday|vacation)\b/.test(msg);
  // Budget/context answers should NOT be treated as follow_up even if they start with question words
  const isBudgetAnswer = /\b(can'?t spend|cannot spend|no more than|max(?:imum)?|under|within|up to)\b/.test(msg) &&
                         /\d/.test(msg);
  if ((isQuestion || hasQuestionMark || isShowQuery) && !hasPlanningKeyword && !isBudgetAnswer && existingContext.destination) {
    intent = 'follow_up';
  }

  if (msg.includes('plan') || msg.includes('trip') || msg.includes('visit') || msg.includes('travel') || msg.includes('go to')) {
    intent = existingContext.destination ? 'edit_trip' : 'new_trip';
  }
  if (msg.includes('change') || /\bmove\b/.test(msg) || msg.includes('swap') || msg.includes('replace') ||
      msg.includes('cheaper') || msg.includes('add') || msg.includes('remove') ||
      msg.includes('revised') || msg.includes('revision') || msg.includes('different') ||
      msg.includes('upgrade') || msg.includes('downgrade') || msg.includes('pricier') || msg.includes('expensive') ||
      msg.includes('update') || /\b(new|another)\s+hotel\b/.test(msg) || /hotel\s+price/.test(msg) ||
      /\b(show me|find me|get me)\s+(a\s+)?(cheaper|revised|different|better|cheaper|pricier|new|another)\b/.test(msg) ||
      /\bactually\s+(?:make|switch|do|go)\b/.test(msg) || /\bmake\s+it\b/.test(msg) ||
      /\bswitch\s+(?:to|destination)\b/.test(msg) || /\binstead\b/.test(msg)) {
    intent = 'edit_trip';
  }

  // Detect editType in fallback
  let editType = null;
  if (intent === 'edit_trip') {
    if (/\b(hotel|accommodation|stay|room|lodge|lodging)\b/.test(msg)) editType = 'change_hotel';
    else if (/\b(flight|airline|fly|flying)\b/.test(msg)) editType = 'reschedule';
    else if (/\badd\b/.test(msg) && !/\bremove\b/.test(msg)) editType = 'add_activity';
    else if (/\b(remove|delete|cancel|skip)\b/.test(msg)) editType = 'remove_activity';
    else if (/\b(budget|cost|price|expensive|cheap|cheaper|pricier|spend)\b/.test(msg)) editType = 'budget_change';
  }

  // day_query only when NAVIGATING to a day, not asking questions ABOUT a day
  const dayNumMatch = msg.match(/day\s+(\d+)/i);
  if (dayNumMatch) {
    const isEditOnDay = msg.includes('add') || msg.includes('remove') || msg.includes('change') || /\bmove\b/.test(msg);
    // If message is a question about a topic on that day → follow_up, not day_query
    const startsWithQuestion = /^(what|how|where|when|why|is|are|can|could|will|does|do)\b/.test(msg);
    const hasTopicKeyword = /\b(weather|temperature|rain|sunny|cost|price|activit|restaurants?|food|eat|drink|hotel|accommodation|area|neighbourhood|transport|flight|airline)\b/.test(msg);
    if (!isEditOnDay) {
      if (startsWithQuestion && hasTopicKeyword) {
        intent = 'follow_up';
      } else {
        intent = 'day_query';
      }
    }
  }

  // Extract destination — layered extraction in priority order
  const purposeKeywords = 'honeymoon|family|business|friends|solo|adventure|cultural|medical|trip|vacation|holiday';
  const activitySuffixes = /\s+(?:backpacking|trekking|hiking|camping|shopping|sightseeing|exploring|diving|surfing|skiing|trek)\b/i;
  const timeSuffixes = /\s+(?:now|today|tomorrow|asap|immediately|urgently|soon|this\s+(?:weekend|week|month)|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month|weekend))\b/i;
  const purposePrefixes = /^(?:honeymoon|family|solo|business|team\s+offsite|team|offsite|corporate|group)\s+/i;
  const hinglishSuffixes = /\s+(?:ke\s+liye|ke\s+lie|jaana|jana|chalna|chalte|chalo|chalein|jate|jaate|jayenge|jaayenge|jaunga|jaungi|chal|hai|hain|ka|ki|ke|ko|mein|me|liye|lie|wala|wali|wale)\b/i;
  const verbSuffixes = /\s+(?:only\s+for\s+\w+|for\s+food|for\s+shopping|client\s+meetings?|meetings?)\b/i;

  // Strip leading travel verbs: "visit kyoto" → "kyoto", "be in singapore" → "singapore"
  function stripTravelVerb(s) {
    return (s || '')
      .replace(/^(?:be\s+in|be\s+at|stay\s+in|visit|go\s+to|go\s+|travel\s+to|see|explore|head\s+to|going\s+to|fly\s+to|fly\s+|flying\s+to|flying\s+)\s*/i, '')
      .trim();
  }
  // Strip trailing connectors: "new york for" → "new york"
  function stripTrailingFor(s) {
    return (s || '').replace(/\s+(?:for|and|the)\s*$/i, '').trim();
  }
  // Clean destination: strip activity/time/purpose/hinglish suffixes and prefixes
  function cleanDestination(s) {
    if (!s) return s;
    // Strip multiple passes for suffixes that may stack (e.g. "goa jaana hai" → "goa")
    for (let i = 0; i < 3; i++) {
      s = s.replace(activitySuffixes, '')
           .replace(timeSuffixes, '')
           .replace(hinglishSuffixes, '')
           .replace(verbSuffixes, '');
    }
    s = s.replace(purposePrefixes, '')
         .replace(/\s+(?:honeymoon|family|solo|business|friends|adventure|cultural|medical|leisure|trip|vacation|holiday|team|offsite|corporate|group)\s*$/i, '') // Strip trailing purpose words
         .replace(/\s+se\s*$/i, '') // Hinglish "se" (from)
         .replace(/^(?:from|to|in|at|near)\s+/i, '') // Strip leading prepositions
         .replace(/^(?:ok|okay|fine|sure|yes|yeah|yep|alright|right|hey)\s+/gi, '') // Strip filler words
         .replace(/^(?:ok|okay|fine|sure|yes|yeah|yep|alright|right|hey)\s+/gi, '') // Run twice
         .replace(/^(?:planning|plan)\s+/i, '') // Strip "planning" prefix
         .trim();
    return s;
  }

  // Pre-clean message for destination extraction: strip exclamation marks
  const msgClean = msg.replace(/[!?]+/g, ' ').replace(/\s+/g, ' ').trim();

  // 1. Greedy "to [city]" — handles "I want to go to Tokyo", stops before "for/in/from"
  //    Also "to go [city]", "to go to [city]"
  //    Stop on comma, digits, prepositions, or end of string
  const toMatch = msgClean.match(/.*\bto\s+(?:be\s+in\s+|stay\s+in\s+|go\s+(?:to\s+)?)?([a-z][a-z\s]+?)(?:\s*,|\s+for\b|\s+in\b|\s+from\b|\s+my\b|\s+with\b|\s+\d|\s*$)/i);

  // 2. "visit/in/how about [city]" — also handles "wanna go [city]", "gonna go [city]"
  const prepositionMatch = !toMatch && msgClean.match(/\b(?:visit|how\s+about|wanna\s+go(?:\s+to)?|gonna\s+go(?:\s+to)?)\s+([a-z][a-z\s]+?)(?:\s*,|\s+for\b|\s+in\b|\s+with\b|\s+\d|\s*$)/i);

  // 3. "City for Purpose" — "New York for business", "Bali for honeymoon"
  const destForPurpose = (!toMatch && !prepositionMatch) &&
    msgClean.match(new RegExp(`^([a-z][a-z\\s]{1,30}?)\\s+for\\s+(?:${purposeKeywords})`, 'i'));

  // 3b. "Purpose trip City" — "family trip rajasthan", "solo trip paris", "honeymoon bali"
  const purposeTripCity = (!toMatch && !prepositionMatch && !destForPurpose) &&
    msgClean.match(new RegExp(`^(?:${purposeKeywords})\\s+(?:trip\\s+(?:to\\s+)?)?([a-z][a-z\\s]{1,25}?)(?:\\s+\\d|\\s+(?:for|in|from|with|budget)|$)`, 'i'));

  // 4. "City Purpose" combo — "Maldives honeymoon", "Goa family trip"
  const comboMatch = (!toMatch && !prepositionMatch && !destForPurpose && !purposeTripCity) &&
    msgClean.match(new RegExp(`^([a-z][a-z\\s]{1,25}?)\\s+(?:${purposeKeywords})`, 'i'));

  // 5. Bare place name — "Tokyo", "Goa", "New York" (guarded against purpose/budget keywords)
  const bareNameMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch) &&
    msg.match(/^([a-z][a-z\s]{1,30})$/i);

  // 6. "N-day [city] [purpose] trip" — e.g. "4-day paris business trip for 1 person"
  //    Also handles "plan a N-day [city]" mid-sentence patterns
  const ndayDestMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch) &&
    msg.match(new RegExp(`\\b\\d+[\\s-]day\\s+([a-z][a-z\\s]{1,25}?)\\s+(?:${purposeKeywords}|trip|vacation)`, 'i'));

  // 7. Leading city before trip indicators: "Singapore 4 nights", "Bangkok next week"
  //    Catches "City + [number/next/this/,]" patterns when other patterns fail
  const leadingCityMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch && !ndayDestMatch) &&
    /\b(\d+\s*(?:nights?|days?|weeks?)|next\s+(?:week|month|weekend)|this\s+(?:month|week|weekend)|asap)\b/i.test(msg) &&
    (() => {
      const m = msg.match(/^([a-z][a-z\s]{1,25}?)\s+(?=\d|\bnext\b|\bthis\b|\basap\b)/i);
      if (!m) return null;
      const c = m[1].trim();
      if (/^(?:i|we|my|me|a|an|the|plan|book|help|want|need|quick|short|long|cheap|budget|luxury|going|travel|flying|just|maybe)/i.test(c)) return null;
      return m;
    })();

  // 8. "need/want/thinking [city]" — "need tokyo", "want bali", "planning goa"
  const verbDestMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch && !ndayDestMatch && !leadingCityMatch) &&
    msg.match(/\b(?:need|want|thinking|planning|considering|booking|fancy|craving)\s+([a-z][a-z\s]{1,25}?)(?:\s*[.,!?]|\s+(?:for|in|from|with|\d)|\s*$)/i);

  // 9. "let's do/just do [city]" — "let's do tokyo", "just fix it" (with destination)
  const letsDoMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch && !ndayDestMatch && !leadingCityMatch && !verbDestMatch) &&
    msg.match(/\b(?:let'?s\s+(?:do|go|try)|just\s+(?:do|fix|book|go))\s+([a-z][a-z\s]{1,25}?)(?:\s*[.,!?]|\s+(?:for|in|from|with|\d)|\s*$)/i);

  // 10. Hinglish: "[city] jaana hai", "[city] chalte hai", "[city] chalo"
  //     Also: "[origin] se [dest] jaana hai" → extract dest part
  const hinglishDestMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch && !ndayDestMatch && !leadingCityMatch && !verbDestMatch && !letsDoMatch) &&
    (() => {
      // "[origin] se [dest] jaana/chalo/etc" — extract destination after "se"
      let m = msg.match(/\b[a-z]+\s+se\s+([a-z][a-z\s]{1,25}?)\s+(?:jaana|jana|chalna|chalte|chalo|chalein|jate|jaate|jayenge|jaayenge|jaunga|jaungi|chal)\b/i);
      if (m) return m;
      // "[dest] jaana/chalo/etc" without "se" prefix
      m = msg.match(/\b([a-z][a-z\s]{1,25}?)\s+(?:jaana|jana|chalna|chalte|chalo|chalein|jate|jaate|jayenge|jaayenge|jaunga|jaungi|chal)\b/i);
      if (m) return m;
      return null;
    })();

  // 11. Exclamation-heavy: "omg japan!!!" or "yay bali!!!"
  const exclamationDestMatch = (!toMatch && !prepositionMatch && !destForPurpose && !comboMatch && !bareNameMatch && !ndayDestMatch && !leadingCityMatch && !verbDestMatch && !letsDoMatch && !hinglishDestMatch) &&
    (() => {
      // Strip exclamations, "omg", "yay", "wow" etc. and check for bare city
      const cleaned = msg.replace(/[!?]+/g, '').replace(/\b(omg|yay|wow|oh|ooh|ahh|yaaas|woah|damn)\b/gi, '').trim();
      // Don't match if it starts with "from", "i want", "i need" or other non-destination patterns
      if (/^(?:from|i\s|we\s|my\s|the\s|a\s|an\s|is\s|are\s|was\s|just|yes|no|ok|sure|fine|budget|how|what|where|when)/i.test(cleaned)) return null;
      const m = cleaned.match(/^([a-z][a-z\s]{1,25}?)(?:\s+\d|\s+(?:for|in|from|with)|$)/i);
      if (m) return m;
      return null;
    })();

  const rawDestination =
    (toMatch ? cleanDestination(stripTravelVerb(toMatch[1])) : null)
    || (prepositionMatch ? cleanDestination(prepositionMatch[1].trim()) : null)
    || (destForPurpose ? cleanDestination(destForPurpose[1].trim()) : null)
    || (purposeTripCity ? cleanDestination(purposeTripCity[1].trim()) : null)
    || (comboMatch ? cleanDestination(stripTrailingFor(comboMatch[1])) : null)
    || (ndayDestMatch ? cleanDestination(ndayDestMatch[1].trim()) : null)
    || (leadingCityMatch ? cleanDestination(leadingCityMatch[1].trim()) : null)
    || (verbDestMatch ? cleanDestination(verbDestMatch[1].trim()) : null)
    || (letsDoMatch ? cleanDestination(letsDoMatch[1].trim()) : null)
    || (hinglishDestMatch ? cleanDestination(hinglishDestMatch[1].trim()) : null)
    || (exclamationDestMatch ? cleanDestination(exclamationDestMatch[1].trim()) : null)
    || (bareNameMatch && !/\d/.test(msg) && !new RegExp(purposeKeywords, 'i').test(msg)
        && !/(plan|trip|hotel|days?|people|budget|holiday|vacation)/i.test(msg)
        ? cleanDestination(bareNameMatch[1].trim()) : null);

  // Post-process: reject empty, very short, or purpose-word destinations
  const purposeWordSet = /^(honeymoon|family|solo|business|friends|adventure|cultural|medical|leisure|trip|vacation|holiday|team|corporate|offsite|group|vegan|vegetarian|flying|be|get|go|fly|stay|plan|book|make|ke|ki|ka|ko|hai|hain|se|me|in|the|a|an|to|for|and|or|my|we|us|it)$/i;

  // Validate — reject vague, empty, purpose-word, or overly short destinations
  // Also suppress destination extraction when message starts with "from" and we're expecting origin
  const isFromAnswer = /^from\s/i.test(msg) && nextMissing === 'origin';
  const cleanedRaw = rawDestination && rawDestination.length > 1 && !purposeWordSet.test(rawDestination) && !isFromAnswer ? rawDestination : null;
  const destination = existingContext.destination
    || (cleanedRaw && !isVaguePhrase(cleanedRaw) ? cleanedRaw : null);

  // Extract days — "X days", "X nights", "X-day"
  const daysMatch = msg.match(/(\d+)[- ](?:days?|nights?|din|raat|raatein)/);

  // "me and N X" → N+1 (speaker + N others) — check before generic travMatch
  const meAndNFallback = msg.match(/\bme and (\d+)\s+(?:others?|friends?|colleagues?|people|mates?|guys|co-?workers?)\b/i);
  // Extract travellers — explicit regex (for context-aware bare numbers, see block below)
  // Skip if meAndNFallback matched, to avoid double-counting the speaker
  const travMatch = !meAndNFallback && msg.match(/(\d+)\s*(?:people|persons?|travell?ers?|pax|guests?|of us|friends?|colleagues?|guys|mates?)/);

  // nextMissing already defined earlier in the function

  // Extract budget — comprehensive, context-aware
  // Always try to extract budget from message — if message explicitly mentions budget, override existing
  let budget = existingContext.budget ?? null;
  const explicitBudgetMention = /\bbudget\b/i.test(msg) || /(?:₹|rs\.?)\s*\d/.test(msg);
  if (budget == null || explicitBudgetMention) {
    const extracted = extractBudget(msg, nextMissing);
    if (extracted !== null) budget = extracted;
  }

  // Context-aware bare number: interpret based on next expected field
  // If message explicitly mentions days, override existing
  let days = daysMatch ? parseInt(daysMatch[1]) : (existingContext.days || null);
  // "actually make it 5 days" / "make it 5 days" → override days even if already set
  const daysOverride = msg.match(/(?:make it|change to|actually)\s+(\d+)\s+days?/i);
  if (daysOverride) days = parseInt(daysOverride[1]);
  let travellers = (meAndNFallback ? parseInt(meAndNFallback[1]) + 1 : null) || (travMatch ? parseInt(travMatch[1]) : null) || (existingContext.travellers || null);

  // Word-number constants shared below
  const wordNums = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10 };
  const isBareWordNumber = (s) => Object.keys(wordNums).some(w => new RegExp(`^\\s*${w}\\s*$`).test(s));

  // Bare digit: interpret based on the next expected field
  const isBareMsgNumber = /^\d{1,3}$/.test(msg.trim());
  if (!daysMatch && !travMatch && budget === (existingContext.budget ?? null) && isBareMsgNumber) {
    const bare = parseBareNumber(msg, 1, 60);
    if (bare !== null) {
      if (nextMissing === 'days' && bare <= 60) days = bare;
      else if (nextMissing === 'travellers' && bare <= 20) travellers = bare;
    }
  }

  // Non-bare traveller patterns ("group of 4", "couple", "just me")
  // For bare word numbers ("two", "three"), also respect question order
  if (!travellers && !isBareMsgNumber) {
    const extracted = extractTravellers(msg);
    if (extracted !== null) {
      const isWordNum = isBareWordNumber(msg.trim());
      // Word numbers respect question order; all other patterns (couple, group of X, etc.) are unambiguous
      if (!isWordNum || nextMissing === 'travellers') {
        travellers = extracted;
      }
    }
  }

  // Bare word number for days ("three nights", or just "three" when days is expected)
  if (!days && (nextMissing === 'days') && !travellers) {
    if (isBareWordNumber(msg.trim())) {
      for (const [word, num] of Object.entries(wordNums)) {
        if (new RegExp(`^\\s*${word}\\s*$`).test(msg.trim())) { days = num; break; }
      }
    }
  }

  // Purpose extraction — also accept groupType as purpose substitute
  const _gtPurposeMap = { couple: 'leisure', family: 'family', solo: 'solo', friends: 'friends', corporate: 'business' };
  const purpose = existingContext.purpose || extractPurpose(msg) || (groupType ? _gtPurposeMap[groupType] : null) || null;

  // Hotel style extraction
  const hotelStyle = existingContext.hotelStyle || extractHotelStyle(msg) || null;

  // Group type extraction — also sync to purpose if unset
  const groupType = existingContext.groupType || extractGroupType(msg) || null;

  // Dates extraction — also capture "flexible / anytime" explicitly
  let dates = existingContext.dates || null;
  if (!dates) {
    if (/\b(flexible|open|anytime|no fixed|no specific|not fixed|whenever|any time|tbd)\b/i.test(msg)) {
      dates = 'flexible';
    } else {
      dates = extractDates(msg) || null;
    }
  }

  // Days — infer from date range if still missing (e.g. "May 10-15" → 5 days)
  if (!days && dates) {
    const inferred = _inferDaysFromDateRange(dates);
    if (inferred) days = inferred;
  }

  // Origin extraction
  const nextMissingForOrigin = getNextMissingField(existingContext);
  const rawOrigin = extractOrigin(msg);
  let origin = existingContext.origin ||
    (rawOrigin && !NON_CITY.test(rawOrigin) && !isVaguePhrase(rawOrigin) ? rawOrigin : null);
  if (!origin && nextMissingForOrigin === 'origin') {
    const bare = msg.trim();
    if (/^[a-z][a-z\s]{1,25}$/i.test(bare) && !/\d/.test(bare) &&
        !NON_CITY.test(bare) && !isVaguePhrase(bare) &&
        !/(plan|trip|hotel|days?|people|budget|holiday|vacation)/i.test(bare)) {
      origin = bare;
    } else {
      // "City, budget" pattern — e.g. "Delhi, 2 lakhs"
      const lc = msg.match(/^([a-z][a-z\s]{1,20}?)\s*[,;]\s*(?:₹|\d|rs\.?)/i);
      if (lc) {
        const c = lc[1].trim();
        if (!NON_CITY.test(c) && !isVaguePhrase(c) && !/(plan|trip|hotel|days?|people|budget|holiday|vacation)/i.test(c)) {
          origin = c;
        }
      }
    }
  }

  const context = {
    ...existingContext,
    destination,
    origin,
    days,
    travellers,
    purpose,
    groupType,
    hotelStyle,
    dates,
    budget
  };

  // If solo/alone, set purpose AND travellers
  if (travellers === 1 && !context.purpose && /\b(solo|alone|just me|only me|myself|by myself)\b/.test(msg)) {
    context.purpose = 'solo';
  }
  // If purpose is solo but travellers not set, set travellers=1
  if (!context.travellers && (context.purpose === 'solo' || /\b(solo|alone|just me|only me|myself|by myself|travelling alone|going solo)\b/.test(msg))) {
    context.travellers = 1;
  }
  // "just my wife and I", "my husband and i" → travellers=2
  if (!context.travellers && /\b(my (wife|husband|partner|spouse) and (i|me)|me and my (wife|husband|partner|spouse)|(husband|wife) and i)\b/i.test(msg)) {
    context.travellers = 2;
  }
  // "just the two of us", "both of us" from extractTravellers may have been missed if it wasn't in the right code path
  if (!context.travellers) {
    const t = extractTravellers(msg);
    if (t) context.travellers = t;
  }

  // Upgrade 'ambiguous' to 'context_answer' if any new value was provided
  if (intent === 'ambiguous') {
    const providedNewValue =
      (budget !== null && budget !== (existingContext.budget ?? null)) ||
      (days && days !== existingContext.days) ||
      (travellers && travellers !== existingContext.travellers) ||
      (destination && destination !== existingContext.destination) ||
      (origin && origin !== existingContext.origin) ||
      (purpose && purpose !== existingContext.purpose) ||
      (hotelStyle && hotelStyle !== existingContext.hotelStyle) ||
      (dates && dates !== existingContext.dates);
    if (providedNewValue) intent = 'context_answer';
  }

  return {
    intent,
    context,
    editType,
    editDetails: null,
    dayNumber: dayNumMatch ? parseInt(dayNumMatch[1]) : null,
    needsMoreInfo: !context.destination,
    followUpQuestion: !context.destination ? "Where would you like to go?" : null
  };
}

// ─── Get Next Missing Field ────────────────────────────
// Returns the name of the next field we need to collect, in question order.
// Matches the grouped question flow: destination → dates/days/travellers → origin/budget → hotelStyle
function getNextMissingField(context) {
  if (!context.destination) return 'destination';
  if (!context.dates) return 'dates';
  if (!context.days) return 'days';
  if (!context.travellers) return 'travellers';
  if (!context.origin) return 'origin';
  if (context.budget == null) return 'budget';
  if (!context.hotelStyle) return 'hotelStyle';
  if (!context.purpose) return 'purpose';
  return null;
}

// ─── Fast-path confidence check ───────────────────────
// Returns true when regex fallback result is trustworthy enough to skip the AI call.
function _isFastPathConfident(fb, msg, existingContext) {
  // Cancel always fast-path
  if (fb.intent === 'cancel') return true;

  // Questions and nuanced edits always need AI
  if (/[?]$/.test(msg.trim())) return false;
  if (/^(what|how|when|where|which|why|is|are|can|will|would|should|could|does|do)\b/i.test(msg.trim())) return false;
  if (/\b(find me|get me|cheaper|better|upgrade|downgrade|revised?|modify|replace|instead of|more like)\b/i.test(msg)) return false;

  // If fallback extracted at least one new context field, trust it
  return _hasNewContext(fb.context, existingContext);
}

function _hasNewContext(newCtx, existing) {
  if (!existing) {
    return !!(newCtx.destination || newCtx.origin || newCtx.days != null ||
              newCtx.travellers != null || newCtx.budget != null ||
              newCtx.purpose || newCtx.groupType || newCtx.hotelStyle || newCtx.dates);
  }
  return (
    (newCtx.destination && newCtx.destination !== existing.destination) ||
    (newCtx.origin && newCtx.origin !== existing.origin) ||
    (newCtx.days != null && newCtx.days !== existing.days) ||
    (newCtx.travellers != null && newCtx.travellers !== existing.travellers) ||
    (newCtx.budget != null && newCtx.budget !== existing.budget) ||
    (newCtx.purpose && newCtx.purpose !== existing.purpose) ||
    (newCtx.groupType && newCtx.groupType !== existing.groupType) ||
    (newCtx.hotelStyle && newCtx.hotelStyle !== existing.hotelStyle) ||
    (newCtx.dates && newCtx.dates !== existing.dates)
  );
}

// ─── Check if we have enough context to generate ──────
export function isContextComplete(context) {
  return !!(
    context.destination &&
    context.origin &&
    context.days &&
    context.travellers &&
    (context.budget !== null && context.budget !== undefined) &&
    (context.purpose || context.groupType)
  );
}

// ─── Get the next missing context question ────────────
export function getMissingContextQuestion(context) {
  if (!context.destination) return "Where would you like to go?";
  if (!context.origin) return "And which city are you flying from?";
  if (!context.days) return "How many days are you planning for?";
  if (!context.travellers) return "How many travellers?";
  if (!context.purpose) return "What's the purpose of your trip? (honeymoon, business, family, solo, etc.)";
  if (context.budget == null) return "What's your total budget for the trip? (in ₹)";
  if (!context.dates) return "When are you planning to travel? (e.g. 'mid-October', 'first week of March', or 'flexible')";
  if (!context.hotelStyle) return "What hotel style do you prefer? (boutique, luxury, budget, etc.)";
  return null; // All done
}
