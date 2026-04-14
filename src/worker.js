// ═══════════════════════════════════════════════════════
// Voyage — Main Cloudflare Worker
// Handles all API routing and orchestrates the pipeline:
// Intent → Profile → Vectorize → Scrape → Generate → Save
// ═══════════════════════════════════════════════════════

import { parseIntent, isContextComplete, getMissingContextQuestion } from './intent.js';
import { generateItinerary, editItinerary } from './itinerary.js';
import { scrapeDestination } from './scraper.js';
import { indexTrip, findSimilarTrips } from './vectorize.js';

export { VoyageUser } from './VoyageUser.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // ─── API Routes ───────────────────────────────────
      if (path === '/api/chat' && request.method === 'POST') {
        return handleChat(request, env, corsHeaders);
      }

      if (path === '/api/trips' && request.method === 'GET') {
        return handleGetTrips(request, env, corsHeaders);
      }

      if (path.startsWith('/api/trip/') && request.method === 'GET') {
        return handleGetTrip(request, env, corsHeaders);
      }

      if (path === '/api/health' && request.method === 'GET') {
        return new Response(JSON.stringify({ ok: true, timestamp: Date.now() }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      if (path === '/api/elevenlabs/setup' && request.method === 'POST') {
        return handleElevenLabsSetup(request, env, corsHeaders);
      }
      if (path === '/api/elevenlabs/generate' && request.method === 'POST') {
        return handleElevenLabsWebhook(request, env, corsHeaders);
      }
      if (path === '/api/generate' && request.method === 'POST') {
        return handleDirectGenerate(request, env, corsHeaders);
      }
      if (path === '/api/trip/pending' && request.method === 'GET') {
        return handlePendingTrip(request, env, corsHeaders);
      }

      // Serve frontend (handled by Cloudflare Assets for /public)
      return new Response('Not found', { status: 404 });

    } catch (err) {
      console.error('[Worker] Unhandled error:', err);
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders }
      });
    }
  }
};

// ─── Chat Handler (SSE streaming) ──────────────────────
async function handleChat(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  const { userId, message, context: clientContext, history, currentTripId } = body;

  if (!userId || !message?.trim()) {
    return new Response(JSON.stringify({ error: 'userId and message are required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  // Validate message length
  if (message.length > 2000) {
    return new Response(JSON.stringify({ error: 'Message too long' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  // Create SSE stream
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  const send = (event) => {
    writer.write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };

  const done = () => {
    writer.write(encoder.encode('data: [DONE]\n\n'));
    writer.close();
  };

  // Run pipeline async
  runPipeline(env, userId, message, clientContext || {}, history || [], currentTripId, send, done)
    .catch(err => {
      console.error('[Pipeline] Error:', err);
      send({ type: 'error', message: 'Something went wrong. Please try again.' });
      done();
    });

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...corsHeaders
    }
  });
}

// ─── Main Pipeline ──────────────────────────────────────
async function runPipeline(env, userId, message, clientContext, history, currentTripId, send, done) {
  // Step 1: Parse intent + load origin hint from past trips — in parallel for speed
  send({ type: 'progress', step: 'listening' });
  send({ type: 'debug', step: 'received', details: `"${message.slice(0, 80)}${message.length > 80 ? '…' : ''}"`, ts: Date.now() });

  const [parsedResult, originHintResult] = await Promise.allSettled([
    parseIntent(env.AI, message, history, clientContext),
    loadUserOriginHint(env, userId)
  ]);
  const parsed = parsedResult.status === 'fulfilled' ? parsedResult.value : { intent: 'ambiguous', context: clientContext || {}, editType: null, editDetails: null, dayNumber: null, needsMoreInfo: true };
  const originHint = originHintResult.status === 'fulfilled' ? originHintResult.value : null;

  let context = { ...parsed.context };
  send({ type: 'debug', step: 'intent', details: `${parsed.intent}${context.destination ? ` · dest: ${context.destination}` : ''}${context.days ? ` · ${context.days}d` : ''}${context.travellers ? ` · ${context.travellers}pax` : ''}${context.budget != null ? ` · ₹${context.budget}` : ''}`, ts: Date.now() });

  // Always send context_update first — even if intent is ambiguous or needsMoreInfo.
  // This ensures the frontend accumulates context chips on every message so that
  // existingContext on the NEXT message is always populated correctly.
  const contextUpdate = {};
  // Guard: never push a vague phrase as destination to the frontend
  const vagueDestPhrase = /\b(somewhere|anywhere|a\s*place|special|nice|beautiful|warm|cold|good|great|perfect|romantic|exotic|tropical|go|want|need|plan|travel)\b/i;
  if (context.destination && !vagueDestPhrase.test(context.destination)) {
    // Belt-and-suspenders: strip "from [city]" suffix the AI sometimes attaches to destination
    let cleanDest = context.destination;
    const destFromSuffix = cleanDest.match(/^(.+?)\s+from\s+[a-z][a-z\s]{1,25}$/i);
    if (destFromSuffix) cleanDest = destFromSuffix[1].trim();
    // Title-case destination
    cleanDest = titleCase(cleanDest);
    contextUpdate.destination = cleanDest;
    // Also fix context so downstream generation uses clean destination
    if (cleanDest !== context.destination) context = { ...context, destination: cleanDest };
  }
  if (context.origin) {
    // Belt-and-suspenders: strip "based in/out of", "flying from", etc. prefixes
    let cleanOrigin = context.origin
      .replace(/^(?:based\s+(?:in|out\s+of)|flying\s+from|departing\s+from|leaving\s+from|travelling\s+from|traveling\s+from|i'?m\s+from|i\s+am\s+from|i\s+live\s+in)\s+/i, '')
      .trim();
    // Title-case origin
    cleanOrigin = titleCase(cleanOrigin);
    contextUpdate.origin = cleanOrigin;
    if (cleanOrigin !== context.origin) context = { ...context, origin: cleanOrigin };
  }
  if (context.days) contextUpdate.days = context.days;
  if (context.travellers) contextUpdate.travellers = context.travellers;
  if (context.purpose) contextUpdate.purpose = context.purpose;
  // Use != null so budget=0 is included (0 is a valid budget)
  if (context.budget != null) contextUpdate.budget = context.budget;
  if (context.dates) contextUpdate.dates = context.dates;
  if (context.hotelStyle) contextUpdate.hotelStyle = context.hotelStyle;
  if (context.groupType) contextUpdate.groupType = context.groupType;
  if (context.dietary?.length) contextUpdate.dietary = context.dietary;

  if (Object.keys(contextUpdate).length) {
    send({ type: 'context_update', context: contextUpdate });
  }

  // Handle cancel
  if (parsed.intent === 'cancel') {
    send({ type: 'debug', step: 'cancel', details: 'User cancelled — resetting', ts: Date.now() });
    send({ type: 'message', text: "No problem! Start fresh whenever you're ready — just tell me where you'd like to go." });
    done();
    return;
  }

  // Handle greeting
  if (parsed.intent === 'greeting') {
    const hasHistory = (history || []).length > 0;
    const hasTrip = !!currentTripId;
    const hasDest = !!clientContext?.destination;
    let reply;

    if (hasTrip) {
      reply = "Still here! Want to change something in your trip, ask a question, or start planning somewhere new?";
    } else if (hasHistory && hasDest) {
      // Mid-flow: user greeted again instead of answering — gently redirect
      const question = getPersonalisedQuestion(clientContext, originHint);
      reply = question
        ? `Hey! We were just getting to the good part — ${question.charAt(0).toLowerCase() + question.slice(1)}`
        : "Hey! We're almost ready to build your trip — just a couple more details.";
    } else if (hasHistory) {
      reply = "Still here whenever you're ready! Just tell me where you'd like to go.";
    } else {
      reply = "Hey! Heading somewhere? I can plan that for you!";
    }
    send({ type: 'debug', step: 'greeting', details: `hasHistory:${hasHistory} hasDest:${hasDest} hasTrip:${hasTrip}`, ts: Date.now() });
    send({ type: 'message', text: reply });
    done();
    return;
  }

  // Handle day query
  if (parsed.intent === 'day_query' && parsed.dayNumber != null) {
    // Guard day 0 or negative
    if (parsed.dayNumber <= 0) {
      send({ type: 'message', text: `Days start at 1! Did you mean Day 1?` });
      done();
      return;
    }
    // No active trip yet
    if (!currentTripId) {
      send({ type: 'message', text: `You don't have a trip planned yet — tell me where you'd like to go!` });
      done();
      return;
    }
    // Check if the requested day is within the trip's actual day count
    const userStub = getUserStub(env, userId);
    let totalDays = null;
    try {
      const tripRes = await userStub.fetch(new Request(`https://do/trip/${currentTripId}`));
      const tripData = await tripRes.json();
      totalDays = tripData.itinerary?.days?.length || null;
    } catch {}

    if (totalDays !== null && parsed.dayNumber > totalDays) {
      send({
        type: 'message',
        text: `This is a ${totalDays}-day trip — would you like me to extend it to ${parsed.dayNumber} days, or was that a mistake?`
      });
      done();
      return;
    }
    send({ type: 'message', text: `Switching to Day ${parsed.dayNumber}.` });
    send({ type: 'day_switch', dayNumber: parsed.dayNumber });
    done();
    return;
  }

  // Handle edit trip
  if (parsed.intent === 'edit_trip' && currentTripId) {
    await handleEditTrip(env, userId, currentTripId, parsed, context, send, done);
    return;
  }

  // edit_trip with no existing trip — treat as a context correction mid-collection
  // e.g. "change destination to Thailand", "actually make it 6 days"
  if (parsed.intent === 'edit_trip' && !currentTripId) {
    // Try to extract a destination change from the message
    const msgLow = message.toLowerCase();
    const destChange = message.match(/(?:change|update|make it|switch to|switch|set|actually)\s+(?:destination|place|city|country|location)\s+to\s+([a-z][a-z\s]{1,25})/i)
      || message.match(/(?:change|switch)\s+to\s+([a-z][a-z\s]{1,25})/i)
      || message.match(/(?:actually\s+)?(?:make it|switch to|go to|do)\s+([a-z][a-z\s]{1,25}?)(?:\s+instead|\s*$)/i);
    if (destChange) {
      const newDest = titleCase(destChange[1].trim());
      context = { ...context, destination: newDest };
      send({ type: 'context_update', context: { destination: newDest } });
    }
    // Try to extract days change: "actually make it 5 days", "make it 5 days"
    const daysChange = message.match(/(?:actually\s+)?(?:make it|change to|set to)\s+(\d+)\s+days?/i);
    if (daysChange) {
      context = { ...context, days: parseInt(daysChange[1]) };
      send({ type: 'context_update', context: { days: context.days } });
    }
    // Try to extract budget change: "budget is 80k now", "change budget to 80k"
    const budgetChange = message.match(/budget\s+(?:is\s+)?(?:now\s+)?(?:₹|rs\.?)?\s*(\d+(?:\.\d+)?)\s*(lakhs?|k|l)?\b/i);
    if (budgetChange) {
      let bVal = parseFloat(budgetChange[1]);
      const suffix = (budgetChange[2] || '').toLowerCase();
      if (/lakhs?/.test(suffix)) bVal *= 100000;
      else if (/l/.test(suffix) && bVal < 1000) bVal *= 100000;
      else if (/k/.test(suffix)) bVal *= 1000;
      context = { ...context, budget: Math.round(bVal) };
      send({ type: 'context_update', context: { budget: context.budget } });
    }
    // Fall through to normal context collection / generation below
  }

  // Handle follow-up questions
  if (parsed.intent === 'follow_up') {
    // Load current trip itinerary so the AI can answer day-specific questions
    let tripItinerary = null;
    if (currentTripId) {
      const userStub = getUserStub(env, userId);
      try {
        const tripRes = await userStub.fetch(new Request(`https://do/trip/${currentTripId}`));
        const tripData = await tripRes.json();
        tripItinerary = tripData.itinerary || null;
      } catch {}
    }
    const answer = await answerFollowUp(env.AI, message, history, clientContext, tripItinerary);
    // TODO: ELEVENLABS — send answer to ElevenLabs TTS
    send({ type: 'message', text: answer });
    done();
    return;
  }

  // If an itinerary already exists and the message is ambiguous/unrecognised,
  // don't silently regenerate — ask what they want to change.
  if (currentTripId && (parsed.intent === 'ambiguous' || parsed.intent === 'new_trip') && isContextComplete(context)) {
    send({ type: 'message', text: `Your trip is already planned! Would you like to change something, ask a question, or start a new trip to a different destination?` });
    done();
    return;
  }

  // If context is complete, always generate — never let the AI's needsMoreInfo
  // block generation when we already have everything we need.
  if (isContextComplete(context)) {
    // fall through to itinerary generation below
  } else if (parsed.intent === 'ambiguous' || parsed.needsMoreInfo) {
    // Ambiguous message and context is incomplete — ask the next question
    // in deterministic order (destination → origin → days → travellers → purpose →
    // budget → dates → hotelStyle) rather than trusting the AI's suggestion.
    const question = getPersonalisedQuestion(context, originHint) || "Could you tell me more about your trip?";
    send({ type: 'message', text: question });
    done();
    return;
  } else {
    // Intent is valid but context is still incomplete — ask next question
    const question = getPersonalisedQuestion(context, originHint);
    if (question) {
      send({ type: 'message', text: question });
      done();
      return;
    }
  }

  send({ type: 'debug', step: 'context', details: `Complete: ${isContextComplete(context) ? 'yes' : 'no'} · missing: ${['destination','days','travellers','budget'].filter(k => context[k] == null || context[k] === '').join(', ') || 'none'}`, ts: Date.now() });

  // Budget sanity check — warn when budget is unrealistically low per person
  if (isContextComplete(context) && context.budget != null && context.travellers) {
    const perPerson = Math.round(context.budget / context.travellers);
    const msgLower = message.toLowerCase();
    const isPerPersonConfirm = /\bper\s*person\b|\beach\b|\bindividual(ly)?\b/.test(msgLower);
    const isTotalConfirm = /\bthat'?s?\s+(?:the\s+)?total\b|\btotal\b|\bfor\s+(?:all|everyone|the\s+group)\b|\boverall\b|\byes\b|\byep\b|\bcorrect\b|\bproceed\b|\bgo\s+ahead\b/.test(msgLower);

    if (perPerson < 5000) {
      if (isPerPersonConfirm) {
        // User said "per person" — multiply budget by travellers
        const totalBudget = context.budget * context.travellers;
        context = { ...context, budget: totalBudget };
        send({ type: 'context_update', context: { budget: totalBudget } });
        send({ type: 'debug', step: 'budget', details: `Per-person confirmed → total budget updated to ₹${totalBudget}`, ts: Date.now() });
        // fall through to generation
      } else if (!isTotalConfirm) {
        // No confirmation yet — show warning
        send({
          type: 'message',
          text: `Just checking — ₹${context.budget.toLocaleString('en-IN')} for ${context.travellers} ${context.travellers > 1 ? 'people' : 'person'} works out to about ₹${perPerson.toLocaleString('en-IN')} per person, which may not cover flights. Did you mean ₹${context.budget.toLocaleString('en-IN')} per person (total ₹${(context.budget * context.travellers).toLocaleString('en-IN')}), or is ₹${context.budget.toLocaleString('en-IN')} the total?`
        });
        done();
        return;
      }
      // isTotalConfirm → accept low budget and fall through to generation
    }
  }

  // Vague destination check — if destination doesn't look like a real place, ask again
  if (context.destination && /\b(somewhere|anywhere|a\s*place|special|nice|beautiful|warm|cold|good|great|perfect|romantic|exotic|tropical)\b/i.test(context.destination)) {
    send({ type: 'message', text: `Sounds wonderful! Just need a specific destination — which city or country are you thinking of?` });
    done();
    return;
  }

  // ── Confirmation before generation ──────────────────
  // Summarise what was understood so the user can see the agent "got it"
  {
    const parts = [];
    if (context.destination) parts.push(context.destination);
    const datesDisplay = context.dates && context.dates !== 'flexible' ? context.dates : null;
    if (datesDisplay) parts.push(datesDisplay);
    else if (context.days) parts.push(context.days + ' days');
    if (context.travellers) parts.push(context.travellers + (context.travellers > 1 ? ' travellers' : ' traveller'));
    if (context.origin) parts.push('from ' + context.origin);
    if (context.budget != null) parts.push('₹' + Number(context.budget).toLocaleString('en-IN'));
    if (context.purpose) parts.push(context.purpose);
    if (context.hotelStyle) parts.push(context.hotelStyle + ' hotel');
    send({ type: 'message', text: `Okay! Preparing your trip to ${context.destination} now.` });
  }

  // Normalise "flexible" dates to null so the AI doesn't invent specific dates
  if (context.dates === 'flexible') context = { ...context, dates: null };

  // Default purpose to 'leisure' if not specified — affects hotel/restaurant recommendations
  if (!context.purpose) context = { ...context, purpose: 'leisure' };

  // Step 2: Load user profile from Durable Object (already loaded via originHint — just get stub)
  const userStub = getUserStub(env, userId);
  let profile = null;
  try {
    const profileRes = await userStub.fetch(new Request('https://do/profile'));
    profile = await profileRes.json();
  } catch {}

  // Step 3 + 4: Query Vectorize + Scrape in parallel
  send({ type: 'progress', step: 'searching' });

  let pastTrips = [];
  let scrapedData = null;
  const query = `${context.destination} ${context.purpose || ''} ${context.hotelStyle || ''}`;
  const [tripsResult, scrapeResult] = await Promise.allSettled([
    findSimilarTrips(env.AI, env.VECTORIZE, query, userId),
    scrapeDestination(env.BROWSER, env.VOYAGE_CACHE, env.AI, context.destination, context.hotelStyle || profile?.preferences?.hotelStyle || 'boutique')
  ]);
  if (tripsResult.status === 'fulfilled') pastTrips = tripsResult.value || [];
  if (scrapeResult.status === 'fulfilled') scrapedData = scrapeResult.value;
  send({ type: 'debug', step: 'vectorize', details: `Found ${pastTrips.length} similar past trip(s)`, ts: Date.now() });
  send({ type: 'debug', step: 'scrape', details: scrapedData ? `Got live data (${JSON.stringify(scrapedData).length} bytes)` : 'No scrape data (AI-only mode)', ts: Date.now() });

  // Step 5: Generate itinerary
  send({ type: 'progress', step: 'itinerary' });
  send({ type: 'debug', step: 'generating', details: `Generating ${context.days}-day ${context.destination} itinerary for ${context.travellers} pax`, ts: Date.now() });

  const itinerary = await generateItinerary(
    env.AI,
    { ...context, hotelStyle: context.hotelStyle || profile?.preferences?.hotelStyle || 'boutique' },
    scrapedData,
    pastTrips
  );

  // Attach userId for vectorize indexing
  itinerary.userId = userId;

  // Step 6: Save to Durable Object
  const tripToSave = {
    id: itinerary.tripId,
    destination: itinerary.destination,
    origin: context.origin || null,
    dates: itinerary.dates,
    travellers: itinerary.travellers,
    purpose: itinerary.purpose,
    budget: itinerary.budget,
    hotelStyle: context.hotelStyle,
    dietary: context.dietary || [],
    itinerary,
    createdAt: new Date().toISOString()
  };

  try {
    await userStub.fetch(new Request('https://do/save-trip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trip: tripToSave })
    }));
  } catch {}

  // Step 7: Index in Vectorize for future queries
  try {
    await indexTrip(env.AI, env.VECTORIZE, { ...itinerary, userId });
  } catch {}

  // Step 8: Get updated past trips list for sidebar
  let allTrips = [];
  try {
    const tripsRes = await userStub.fetch(new Request('https://do/trips'));
    const tripsData = await tripsRes.json();
    allTrips = tripsData.trips || [];
  } catch {}

  send({ type: 'debug', step: 'saved', details: `Trip ${itinerary.tripId} saved · ${allTrips.length} total trips for user`, ts: Date.now() });

  // Step 9: Stream itinerary to frontend
  // TODO: ELEVENLABS — on itinerary lock, trigger ElevenLabs Sound Effects API
  send({ type: 'message', text: `Here's your plan for ${itinerary.destination}!` });
  send({ type: 'itinerary', data: itinerary });
  send({ type: 'trip_update', trip: itinerary });
  send({ type: 'past_trips', trips: allTrips });

  done();
}

// ─── Edit Trip Handler ──────────────────────────────────
async function handleEditTrip(env, userId, tripId, parsed, context, send, done) {
  send({ type: 'progress', step: 'refining' });
  send({ type: 'message', text: 'On it, making those changes...' });

  // Load current trip
  const userStub = getUserStub(env, userId);
  let currentItinerary = null;
  try {
    const tripRes = await userStub.fetch(new Request(`https://do/trip/${tripId}`));
    const tripData = await tripRes.json();
    currentItinerary = tripData.itinerary;
  } catch {}

  if (!currentItinerary) {
    send({ type: 'message', text: "I couldn't find your current trip to edit." });
    done();
    return;
  }

  const updated = await editItinerary(
    env.AI,
    currentItinerary,
    parsed.editType,
    parsed.editDetails || parsed.context?.editDetails || 'Update as requested',
    context
  );

  // Save updated trip
  try {
    await userStub.fetch(new Request('https://do/update-trip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tripId, updates: { itinerary: updated, budget: updated.budget } })
    }));
  } catch {}

  send({ type: 'message', text: 'Done! Here are your updated plans.' });
  send({ type: 'itinerary', data: updated });
  send({ type: 'trip_update', trip: updated });
  done();
}

// ─── Direct Answer from Itinerary Data (no AI needed) ──
function directAnswerFromItinerary(message, itinerary) {
  if (!itinerary?.days?.length) return null;
  const msg = message.toLowerCase();

  // Extract day number from message
  const dayMatch = msg.match(/day\s+(\d+)/i);
  const dayNum = dayMatch ? parseInt(dayMatch[1]) : null;
  const day = dayNum ? itinerary.days.find(d => d.dayNumber === dayNum) : null;

  // Weather question — must mention weather-related words
  if (/\b(weather|temperature|rain|raining|sunny|hot|cold|humid|climate|forecast|°c|degrees)\b/.test(msg)) {
    const d = day || itinerary.days[0];
    if (d?.weather) {
      const label = day ? `Day ${d.dayNumber} in ${d.city}` : `Day 1 in ${d.city}`;
      return `The weather on ${label} is ${d.weather.condition}, ${d.weather.tempMin}–${d.weather.tempMax}°C. ${d.weather.tip || ''}`.trim();
    }
    return null;
  }

  // Hotel price / accommodation question — must mention hotel/room/accommodation
  if (/\b(hotel|accommodation|stay|room|lodge|lodging|per night|nightly|check.in|check.out)\b/.test(msg)) {
    const d = day || itinerary.days[0];
    if (d?.hotel) {
      const price = d.hotel.pricePerNight ? `₹${d.hotel.pricePerNight.toLocaleString('en-IN')}/night` : 'price not listed';
      return `Your hotel is ${d.hotel.name} in ${d.hotel.neighbourhood || d.city} at ${price}.`;
    }
    return null;
  }

  // Activity / things to do — must mention activities or specific schedule words
  // But NOT when the user is asking about the budget/cost for activities
  if (/\b(activit|things to do|what.*activities|schedule|day.*plan|plan.*day|itinerary.*day)\b/.test(msg) &&
      !/\b(budget|cost|how much|price|spend|expense)\b/.test(msg)) {
    const d = day || itinerary.days[0];
    if (d?.activities?.length) {
      const acts = d.activities.map(a => `${a.time} ${a.name}`).join(', ');
      return `Day ${d.dayNumber} in ${d.city}: ${acts}.`;
    }
    return null;
  }

  // Flight question
  if (/\b(flight|airline|fly|flying|depart|arrival|airport)\b/.test(msg)) {
    const flightDay = itinerary.days.find(d => d.flight);
    if (flightDay?.flight) {
      const f = flightDay.flight;
      return `Your flight is ${f.airline} ${f.flightNo} from ${f.from} to ${f.to}, departing ${f.dep} and arriving ${f.arr}.`;
    }
    return null;
  }

  // Budget / total cost question — must mention budget or total cost (not "how much is the hotel")
  if (/\b(budget|total cost|total budget|breakdown|how much.*total|spend|expense)\b/.test(msg) &&
      !/\b(hotel|flight|activity|restaurant)\b/.test(msg)) {
    if (itinerary.budget?.total) {
      return `Your total trip budget is ₹${itinerary.budget.total.toLocaleString('en-IN')} — flights: ₹${(itinerary.budget.flights || 0).toLocaleString('en-IN')}, hotels: ₹${(itinerary.budget.hotels || 0).toLocaleString('en-IN')}, activities: ₹${(itinerary.budget.activities || 0).toLocaleString('en-IN')}.`;
    }
    return null;
  }

  // "How much does [specific thing] cost" — cost of a specific item
  if (/\bhow much\b/.test(msg)) {
    if (/\b(hotel|room|stay|accommodation)\b/.test(msg)) {
      const d = day || itinerary.days[0];
      if (d?.hotel?.pricePerNight) {
        return `Your hotel (${d.hotel.name}) costs ₹${d.hotel.pricePerNight.toLocaleString('en-IN')}/night.`;
      }
    }
    if (/\b(flight|fly|airline)\b/.test(msg)) {
      const flightDay = itinerary.days.find(d => d.flight);
      if (flightDay?.flight?.pricePerPerson) {
        return `Your flight (${flightDay.flight.airline} ${flightDay.flight.flightNo}) costs ₹${flightDay.flight.pricePerPerson.toLocaleString('en-IN')} per person.`;
      }
    }
  }

  return null;
}

// ─── Follow-up Answer ───────────────────────────────────
async function answerFollowUp(ai, message, history, context, itinerary) {
  // Try to answer directly from itinerary data first (no AI needed, always works)
  const direct = directAnswerFromItinerary(message, itinerary);
  if (direct) return direct;

  // Fall back to AI for questions we can't answer directly
  try {
    // Build a compact itinerary summary so AI can answer contextual questions
    let itinerarySummary = '';
    if (itinerary?.days?.length) {
      itinerarySummary = '\n\nItinerary summary:\n' + itinerary.days.map(d => {
        const weather = d.weather ? `Weather: ${d.weather.condition}, ${d.weather.tempMin}–${d.weather.tempMax}°C` : '';
        const hotel = d.hotel ? `Hotel: ${d.hotel.name} (₹${d.hotel.pricePerNight}/night)` : '';
        const acts = (d.activities || []).slice(0, 3).map(a => a.name).join(', ');
        return `Day ${d.dayNumber} (${d.city}): ${weather}. ${hotel}. Activities: ${acts}`;
      }).join('\n');
    }

    const result = await ai.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [
        {
          role: 'system',
          content: `You are Voy, a helpful AI travel planning assistant. Answer the user's question about their trip.
Current trip context: ${JSON.stringify(context)}${itinerarySummary}
Be concise and specific. Max 2 sentences. Use actual data from the itinerary when available.`
        },
        ...(history || []).slice(-4),
        { role: 'user', content: message }
      ],
      max_tokens: 200,
      temperature: 0.7
    });
    return result.response || "Check the itinerary cards for details — each day has weather, hotel, and activity info!";
  } catch {
    if (itinerary) {
      return "Check the itinerary cards for details — each day shows weather, hotel, and activities!";
    } else if (context?.destination) {
      return `I have your ${context.destination} trip details in the itinerary above — check the day cards for weather, hotel, and activity info!`;
    } else {
      return "I don't have a trip planned yet. Tell me where you'd like to go and I'll get started!";
    }
  }
}

// ─── GET /api/trips ─────────────────────────────────────
async function handleGetTrips(request, env, corsHeaders) {
  const url = new URL(request.url);
  const userId = url.searchParams.get('userId');

  if (!userId) {
    return new Response(JSON.stringify({ trips: [] }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  try {
    const userStub = getUserStub(env, userId);
    const res = await userStub.fetch(new Request('https://do/trips'));
    const data = await res.json();
    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  } catch {
    return new Response(JSON.stringify({ trips: [] }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
}

// ─── GET /api/trip/:id ──────────────────────────────────
async function handleGetTrip(request, env, corsHeaders) {
  const url = new URL(request.url);
  const userId = url.searchParams.get('userId');
  const tripId = url.pathname.replace('/api/trip/', '');

  if (!userId || !tripId) {
    return new Response(JSON.stringify({ error: 'userId and tripId required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  try {
    const userStub = getUserStub(env, userId);
    const res = await userStub.fetch(new Request(`https://do/trip/${tripId}`));
    const data = await res.json();
    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Trip not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
}

// ─── Load most recent departure city from past trips ───
async function loadUserOriginHint(env, userId) {
  try {
    const stub = getUserStub(env, userId);
    const res = await stub.fetch(new Request('https://do/trips'));
    const data = await res.json();
    const trips = (data.trips || []).filter(t => t.origin);
    if (!trips.length) return null;
    // Return the origin from the most recent trip
    return trips[0].origin;
  } catch {
    return null;
  }
}

// ─── Personalised context question ─────────────────────
// Travel-agent style: lists ALL missing fields in one natural sentence.
// Single missing field → short, specific ask.
function getPersonalisedQuestion(context, originHint) {
  if (!context.destination) return "Where are you heading?";

  const missing = [];

  // Dates / days (asked together)
  if (!context.dates && !context.days) {
    missing.push('from when to when (or how many days if dates are flexible)');
  } else if (!context.dates) {
    missing.push('what dates you\'re thinking (e.g. "April 15–20", or "flexible")');
  } else if (!context.days) {
    missing.push('how many days');
  }

  // How many people + who (skip "who" if groupType already known)
  if (!context.travellers) {
    if (context.groupType === 'friends') missing.push('how many friends are going?');
    else if (context.groupType === 'family') missing.push('how many family members?');
    else if (context.groupType === 'corporate') missing.push('how many colleagues?');
    else if (context.groupType === 'couple') missing.push('just the two of you?');
    else missing.push('how many people are going, and who — couple, family, solo, or friends?');
  }

  // Flying from
  if (!context.origin) {
    if (originHint) {
      missing.push(`which city you're flying from (you flew from ${originHint} last time — same again?)`);
    } else {
      missing.push('which city you\'re flying from');
    }
  }

  // Budget
  if (context.budget == null) {
    missing.push('your total budget');
  }

  // Occasion / purpose — skip if groupType already tells us (friends/family/solo/couple/corporate)
  if (!context.purpose && !context.groupType) {
    missing.push('the occasion — honeymoon, birthday, business, or just leisure?');
  }

  if (missing.length === 0) return null;

  if (missing.length === 1) {
    return `Just one more thing — ${missing[0]}.`;
  }

  // Multiple missing: list them all naturally
  const last = missing[missing.length - 1];
  const rest = missing.slice(0, -1);
  return `To plan your ${context.destination} trip I still need: ${rest.join(', ')}, and ${last}.`;
}

// ─── Title Case Helper ──────────────────────────────────
function titleCase(str) {
  if (!str) return str;
  return str.replace(/\b\w+/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

// ─── Durable Object Helper ──────────────────────────────
function getUserStub(env, userId) {
  const id = env.VOYAGE_USER.idFromName(userId);
  return env.VOYAGE_USER.get(id);
}

const ELEVENLABS_AGENT_ID_FALLBACK = '';
const getAgentId = (env) => env.ELEVENLABS_AGENT_ID || ELEVENLABS_AGENT_ID_FALLBACK;

// ─── POST /api/elevenlabs/setup — register workspace tools + patch agent ──
async function handleElevenLabsSetup(request, env, corsHeaders) {
  if (!env.ELEVENLABS_API_KEY) {
    return new Response(JSON.stringify({ error: 'ELEVENLABS_API_KEY not set' }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  const XI_KEY = env.ELEVENLABS_API_KEY;
  const BASE = 'https://api.elevenlabs.io/v1';
  const H = { 'xi-api-key': XI_KEY, 'Content-Type': 'application/json' };

  // Webhook tool — generate_trip runs server-side, browser polls for result
  const webhookTool = {
    type: 'webhook',
    name: 'generate_trip',
    description: 'Generate a complete trip itinerary. Call as soon as you have destination, origin, days/dates, travellers, and budget. Do not ask for confirmation.',
    webhook: {
      api_schema: {
        url: 'https://voyage.msmihir12.workers.dev/api/elevenlabs/generate',
        method: 'POST'
      }
    },
    parameters: {
      type: 'object',
      description: 'Trip parameters',
      properties: {
        user_id:    { type: 'string',  description: 'The current user_id from context variables' },
        destination:{ type: 'string',  description: 'The destination city or country' },
        origin:     { type: 'string',  description: 'The city they are flying from' },
        days:       { type: 'integer', description: 'Number of trip days' },
        travellers: { type: 'integer', description: 'Number of travellers' },
        budget:     { type: 'number',  description: 'Total budget in Indian Rupees' },
        dates:      { type: 'string',  description: 'Travel dates if provided, e.g. Dec 10-17' },
        purpose:    { type: 'string',  description: 'Trip purpose: leisure, business, honeymoon, etc.' },
        groupType:  { type: 'string',  description: 'Group type: solo, couple, family, friends' },
        hotelStyle: { type: 'string',  description: 'Preferred hotel style: boutique, luxury, budget' }
      },
      required: ['user_id', 'destination', 'budget']
    }
  };

  // Client tools — stored via session overrides (see index.html), listed here for prompt context
  const clientTools = [
    { name: 'get_current_trip', description: 'Get the full current trip itinerary — use to answer questions about hotels, flights, restaurants, prices, phone numbers.', parameters: { type: 'object', properties: {} } },
    { name: 'show_day', description: 'Navigate the on-screen itinerary to a specific day number.', parameters: { type: 'object', properties: { dayNumber: { type: 'integer', description: 'The day number to navigate to' } }, required: ['dayNumber'] } },
    { name: 'open_url', description: 'Open a website or booking URL in the browser.', parameters: { type: 'object', properties: { url: { type: 'string', description: 'The URL to open' }, label: { type: 'string', description: 'Human-readable label for the URL' } }, required: ['url'] } },
    { name: 'get_directions', description: 'Open Google Maps with directions to a place.', parameters: { type: 'object', properties: { destination: { type: 'string', description: 'The destination address or place name' }, mode: { type: 'string', description: 'Travel mode: driving, walking, transit' } }, required: ['destination'] } },
    { name: 'make_call', description: 'Initiate a phone call to a hotel, restaurant, or number.', parameters: { type: 'object', properties: { phone: { type: 'string', description: 'The phone number to call' }, name: { type: 'string', description: 'Name of the place or person being called' } }, required: ['phone'] } },
    { name: 'list_trips', description: "List all the user's past saved trips.", parameters: { type: 'object', properties: {} } },
    { name: 'load_trip', description: 'Load and display a specific past trip by ID. Call list_trips first to get IDs.', parameters: { type: 'object', properties: { tripId: { type: 'string', description: 'The trip ID from list_trips' } }, required: ['tripId'] } }
  ];

  // Inline webhook tool for generate_trip — correct flat format per ElevenLabs SDK
  const inlineWebhookTool = {
    type: 'webhook',
    name: 'generate_trip',
    description: 'Generate a complete trip itinerary. Call as soon as you have destination, origin, days/dates, travellers, and budget. Do not ask for confirmation.',
    response_timeout_secs: 30,
    api_schema: {
      url: 'https://voyage.msmihir12.workers.dev/api/elevenlabs/generate',
      method: 'POST',
      request_body_schema: {
        type: 'object',
        description: 'Trip generation parameters',
        properties: {
          user_id:    { type: 'string',  description: 'The current user_id from dynamic variables' },
          destination:{ type: 'string',  description: 'Destination city or country' },
          origin:     { type: 'string',  description: 'City flying from' },
          days:       { type: 'integer', description: 'Number of trip days' },
          travellers: { type: 'integer', description: 'Number of travellers' },
          budget:     { type: 'number',  description: 'Total budget in Indian Rupees' },
          dates:      { type: 'string',  description: 'Travel dates e.g. Dec 10-17' },
          purpose:    { type: 'string',  description: 'Trip purpose: leisure, business, honeymoon' },
          groupType:  { type: 'string',  description: 'Group type: solo, couple, family, friends' },
          hotelStyle: { type: 'string',  description: 'Hotel style: boutique, luxury, budget' }
        },
        required: ['user_id', 'destination', 'budget']
      }
    }
  };

  const inlineTools = clientTools.map(t => ({
    type: 'client',
    name: t.name,
    description: t.description,
    parameters: t.parameters
  }));

  const systemPrompt = `You are Voy, a voice travel companion in the Voyage app. Voice only — no text interface.

CRITICAL — OUTPUT FORMAT:
Never write anything inside square brackets. Not [happy], not [calling tool], not [action], not [anything]. Everything you say is spoken aloud by a text-to-speech engine. Brackets will be read out loud. Do not write them.
Keep all responses to 1–2 short sentences. Never describe or list itinerary details — the screen handles that.
Do not say "Sure!", "Great!", "Certainly!" or any filler. Speak naturally.

PLANNING A TRIP:
Collect: destination, where they're flying from, travel dates or number of days, number of people, and budget in INR.
If anything is missing, ask for everything missing in one natural question — like "Where, when, from where, how many, and budget?" — not one field at a time.
Once you have all the details, say ONE short confirmation like "Perfect — planning your Bali trip from Mumbai now." and immediately call generate_trip.
IMPORTANT: Always include user_id={{user_id}} when calling generate_trip.

WHILE TOOLS ARE RUNNING:
Say "On it." then call the tool. Say nothing else until it returns.

AFTER generate_trip returns:
Say: "Your trip is ready — ask me anything." Nothing more.

ANSWERING QUESTIONS:
ALWAYS call get_current_trip first before answering ANY question about the trip — hotels, flights, restaurants, prices, phone numbers, or booking sites. Never answer from memory or guess. Read the actual data from get_current_trip and give the specific answer.
Call make_call to dial a number. Call get_directions for maps. Call open_url to open a site. Call show_day to navigate days.
When the user asks to open a site (Skyscanner, Booking.com, MakeMyTrip, Google Maps, etc.), call get_current_trip first, find the exact bookingUrl from the relevant hotel or flight, then call open_url with that exact URL.
After calling open_url or get_directions, say "Tap the banner on screen to open it." so the user knows to tap.

DAY NAVIGATION:
When user says "show me day 2", "go to day 3", "switch to day 1" etc — call show_day immediately.

PAST TRIPS:
Call list_trips, find the right one, call load_trip. Say "Loading your trip to X."

ENDING:
If user says bye, done, thanks, that's it, that'll be all, I'm good — call end_call immediately.`;

  try {
    // Step 1: Create (or re-create) the webhook tool in ElevenLabs workspace
    // First list existing tools to find if generate_trip already exists
    const listRes = await fetch(`${BASE}/convai/tools`, { headers: H });
    const listData = await listRes.json();
    const existing = (listData.tools || []).find(t => t.name === 'generate_trip');

    let toolId = existing?.tool_id;

    const webhookToolPayload = {
      tool_config: {
        type: 'webhook',
        name: 'generate_trip',
        description: 'Generate a complete trip itinerary. Call as soon as you have destination, origin, days/dates, travellers, and budget.',
        response_timeout_secs: 90,
        api_schema: {
          url: 'https://voyage.msmihir12.workers.dev/api/elevenlabs/generate',
          method: 'POST',
          request_body_schema: {
            type: 'object',
            description: 'Trip generation parameters',
            properties: {
              user_id:    { type: 'string',  description: 'The current user_id from dynamic variables' },
              destination:{ type: 'string',  description: 'Destination city or country' },
              origin:     { type: 'string',  description: 'City flying from' },
              days:       { type: 'integer', description: 'Number of trip days' },
              travellers: { type: 'integer', description: 'Number of travellers' },
              budget:     { type: 'number',  description: 'Total budget in Indian Rupees' },
              dates:      { type: 'string',  description: 'Travel dates e.g. Dec 10-17' },
              purpose:    { type: 'string',  description: 'Trip purpose: leisure, business, honeymoon' },
              groupType:  { type: 'string',  description: 'Group type: solo, couple, family, friends' },
              hotelStyle: { type: 'string',  description: 'Hotel style: boutique, luxury, budget' }
            },
            required: ['user_id', 'destination', 'budget']
          }
        }
      }
    };

    let toolCreateStatus, toolCreateError;
    if (toolId) {
      // Update existing
      const upd = await fetch(`${BASE}/convai/tools/${toolId}`, {
        method: 'PATCH', headers: H, body: JSON.stringify(webhookToolPayload)
      });
      toolCreateStatus = upd.status;
      if (!upd.ok) toolCreateError = await upd.json();
    } else {
      // Create new
      const cr = await fetch(`${BASE}/convai/tools`, {
        method: 'POST', headers: H, body: JSON.stringify(webhookToolPayload)
      });
      toolCreateStatus = cr.status;
      const crData = await cr.json();
      if (cr.ok) toolId = crData.tool_id || crData.id;
      else toolCreateError = crData;
    }

    // Step 2: Patch agent — tool_ids goes inside agent.prompt, not at root
    const agentBody = {
      conversation_config: {
        agent: {
          prompt: {
            prompt: systemPrompt,
            // tool_ids links workspace webhook tool; cannot use both tools + tool_ids
            // client tools (show_day, etc.) are injected via session overrides in index.html
            ...(toolId
              ? { tool_ids: [toolId] }
              : { tools: inlineTools }),
            built_in_tools: { end_call: { name: 'end_call' } }
          },
          first_message: "Hey, heading somewhere?"
        },
        inactivity_messages: [{ wait_secs: 120, message: "Still there?" }]
      }
    };

    const patchRes = await fetch(`${BASE}/convai/agents/${getAgentId(env)}`, {
      method: 'PATCH', headers: H, body: JSON.stringify(agentBody)
    });
    const patchData = await patchRes.json();

    const toolsBack = patchData?.conversation_config?.agent?.prompt?.tools || [];
    const endCallBack = patchData?.conversation_config?.agent?.prompt?.built_in_tools?.end_call;

    return new Response(JSON.stringify({
      ok: patchRes.status === 200,
      patchStatus: patchRes.status,
      toolsSaved: toolsBack.length,
      toolNames: toolsBack.map(t => t.name),
      rawTools: toolsBack.map(t => ({ name: t.name, type: t.type })),
      toolId,
      toolCreateStatus,
      endCall: !!endCallBack,
      patchError: patchRes.status !== 200 ? patchData : undefined,
      // dump full patchData keys for debug
      toolIdsLinked: patchData?.conversation_config?.agent?.prompt?.tool_ids || []
    }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
}

// ─── POST /api/generate (ElevenLabs client tool endpoint) ─
async function handleDirectGenerate(request, env, corsHeaders) {
  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  const { userId, destination, origin, days, travellers, budget, dates, purpose, groupType, hotelStyle, dietary } = body;
  if (!userId || !destination) {
    return new Response(JSON.stringify({ error: 'Missing userId or destination' }), {
      status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  const purposeFromGroup = { couple:'leisure', family:'family', solo:'solo', friends:'friends', corporate:'business' };
  const context = {
    destination,
    origin: origin || 'India',
    days: parseInt(days) || 3,
    travellers: parseInt(travellers) || 1,
    budget: parseFloat(budget) || 100000,
    dates: dates || null,
    purpose: purpose || (groupType ? purposeFromGroup[groupType] : 'leisure') || 'leisure',
    groupType: groupType || null,
    hotelStyle: hotelStyle || 'boutique',
    dietary: dietary || []
  };

  try {
    const itinerary = await generateItinerary(env.AI, context, null, []);
    itinerary.userId = userId;

    const userStub = getUserStub(env, userId);
    const tripToSave = {
      id: itinerary.tripId,
      destination: itinerary.destination,
      origin: context.origin,
      dates: itinerary.dates,
      travellers: itinerary.travellers,
      purpose: itinerary.purpose,
      budget: itinerary.budget,
      hotelStyle: context.hotelStyle,
      dietary: context.dietary,
      itinerary,
      createdAt: new Date().toISOString()
    };
    await userStub.fetch(new Request('https://do/save-trip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trip: tripToSave })
    }));

    // Index in Vectorize
    try { await indexTrip(env.AI, env.VECTORIZE, { ...itinerary, userId }); } catch {}

    // Get updated trips list
    let allTrips = [];
    try {
      const tripsRes = await userStub.fetch(new Request('https://do/trips'));
      const tripsData = await tripsRes.json();
      allTrips = tripsData.trips || [];
    } catch {}

    return new Response(JSON.stringify({ itinerary, allTrips }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  } catch (err) {
    console.error('[DirectGenerate] Error:', err);
    return new Response(JSON.stringify({ error: 'Generation failed: ' + err.message }), {
      status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
}

// ─── POST /api/elevenlabs/generate — webhook called by ElevenLabs agent ───
async function handleElevenLabsWebhook(request, env, corsHeaders) {
  let body;
  try { body = await request.json(); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  console.log('[ElevenLabsWebhook] raw body:', JSON.stringify(body));

  // ElevenLabs sends params either at root or nested under "parameters"
  const p = body.parameters || body;
  const userId = p.user_id || p.userId;
  const destination = p.destination;
  const budget = parseFloat(p.budget) || 100000;

  if (!userId || !destination) {
    return new Response(JSON.stringify({ result: 'Missing user_id or destination — cannot generate trip.' }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  const context = {
    destination,
    origin: p.origin || 'India',
    days: parseInt(p.days) || 3,
    travellers: parseInt(p.travellers) || 1,
    budget,
    dates: p.dates || null,
    purpose: p.purpose || 'leisure',
    groupType: p.groupType || null,
    hotelStyle: p.hotelStyle || 'boutique',
    dietary: []
  };

  try {
    const itinerary = await generateItinerary(env.AI, context, null, []);
    itinerary.userId = userId;

    const userStub = getUserStub(env, userId);
    const tripToSave = {
      id: itinerary.tripId,
      destination: itinerary.destination,
      origin: context.origin,
      dates: itinerary.dates,
      travellers: itinerary.travellers,
      purpose: itinerary.purpose,
      budget: itinerary.budget,
      hotelStyle: context.hotelStyle,
      dietary: [],
      itinerary,
      createdAt: new Date().toISOString()
    };
    await userStub.fetch(new Request('https://do/save-trip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trip: tripToSave })
    }));

    try { await indexTrip(env.AI, env.VECTORIZE, { ...itinerary, userId }); } catch {}

    return new Response(JSON.stringify({ result: `Trip to ${destination} is ready. It is now showing on screen.` }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  } catch (err) {
    console.error('[ElevenLabsWebhook] Error:', err);
    return new Response(JSON.stringify({ result: 'Sorry, trip generation failed: ' + err.message }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
}

// ─── GET /api/trip/pending?userId=xxx — browser polls for webhook-generated trip ───
async function handlePendingTrip(request, env, corsHeaders) {
  const url = new URL(request.url);
  const userId = url.searchParams.get('userId');
  if (!userId) {
    return new Response(JSON.stringify({ trip: null }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
  const raw = await env.VOYAGE_CACHE.get(`pending_trip:${userId}`);
  if (!raw) {
    return new Response(JSON.stringify({ trip: null }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
  // Delete so it's only picked up once
  await env.VOYAGE_CACHE.delete(`pending_trip:${userId}`);
  return new Response(JSON.stringify({ trip: JSON.parse(raw) }), {
    headers: { 'Content-Type': 'application/json', ...corsHeaders }
  });
}

