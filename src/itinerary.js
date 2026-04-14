// ═══════════════════════════════════════════════════════
// Itinerary Generator — Workers AI powered
// Builds structured trip JSON from context + scraped data
// ═══════════════════════════════════════════════════════

export async function generateItinerary(ai, context, scrapedData, pastTrips) {
  const tripId = 'trip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

  const systemPrompt = `You are an expert AI travel planner. Generate a detailed, realistic trip itinerary.

Return ONLY valid JSON matching this exact structure (no markdown, no explanation):
{
  "tripId": "${tripId}",
  "destination": "string",
  "dates": "string or null (use null if no specific dates provided)",
  "travellers": number,
  "purpose": "string",
  "budget": {
    "total": number,
    "flights": number,
    "hotels": number,
    "activities": number,
    "remaining": number
  },
  "days": [
    {
      "dayNumber": 1,
      "city": "string",
      "weather": {
        "tempMin": number,
        "tempMax": number,
        "condition": "Sunny|Cloudy|Rainy|Partly Cloudy|Clear|Thunderstorm|Snow|Windy|Foggy",
        "tip": "string"
      },
      "flight": {
        "airline": "string",
        "flightNo": "string",
        "from": "${context.origin ? context.origin.split(' ')[0].toUpperCase().slice(0,3) + ' airport (e.g. Mumbai=BOM, Delhi=DEL, Bangalore=BLR, Hyderabad=HYD, Chennai=MAA, Kolkata=CCU, Pune=PNQ)' : 'Indian city airport code (BOM/DEL/BLR/HYD/MAA/CCU)'}",
        "to": "destination airport code",
        "dep": "08:45",
        "arr": "16:30",
        "pricePerPerson": number,
        "bookingUrl": "https://skyscanner.com"
      },
      "hotel": {
        "name": "string",
        "neighbourhood": "string",
        "style": "Boutique|Luxury|Budget|Business",
        "pricePerNight": number,
        "bookingUrl": "https://booking.com",
        "address": "string",
        "fromMemory": false
      },
      "returnFlight": {
        "airline": "string",
        "flightNo": "string",
        "from": "destination airport code",
        "to": "origin airport code",
        "dep": "14:00",
        "arr": "18:30",
        "pricePerPerson": number,
        "bookingUrl": "https://skyscanner.com"
      },
      "airportTransfer": {
        "provider": "string",
        "price": number,
        "bookingUrl": "string",
        "address": "string"
      },
      "activities": [
        {
          "time": "19:00",
          "name": "string",
          "type": "attraction|restaurant|experience",
          "cuisine": "string (for restaurants)",
          "free": boolean,
          "pricePerPerson": number,
          "address": "string",
          "phone": "string or null",
          "reservationUrl": "string or null"
        }
      ]
    }
  ]
}

CRITICAL RULES:
- ALL prices in Indian Rupees (₹). Use realistic INR amounts.
- budget.flights + budget.hotels + budget.activities + budget.remaining = budget.total (exactly)
- flight card ONLY on day 1 (outbound journey)
- returnFlight card ONLY on the LAST day (return journey home)
- hotel card on every day (same hotel or different for multi-city)
- For single-city trips (all days in same city), use the EXACT SAME hotel name for ALL days. Do NOT generate different hotels per day.
- Only use different hotels when the trip covers multiple different cities.
- airportTransfer only on day 1
- 4-6 activities per day including 2-3 restaurants (type: "restaurant"). NEVER fewer than 4 activities per day.
- Restaurants should have phone numbers (realistic local numbers)
- Attractions with addresses but phone: null if not applicable
- reservationUrl: use realistic booking sites (resy.com, opentable.com, official site URLs)
- bookingUrl: vary booking sites. Use Booking.com, Agoda (https://agoda.com), MakeMyTrip (https://makemytrip.com), Hotels.com, Yatra (https://yatra.com). Do NOT always use Booking.com.
- fromMemory: true only if this hotel appears in past trips provided
- Include practical weather tips based on destination and season
- If dates are not provided (null/flexible), set the "dates" field to null — NEVER invent date ranges like "Oct 14-19"`;

  const userPrompt = `Plan a ${context.days}-day trip to ${context.destination} for ${context.travellers} traveller(s).
Origin city (MUST USE for flight "from" field): ${context.origin || 'Unknown — use realistic Indian metro airport code'}
Purpose: ${context.purpose || 'leisure'}
Group type: ${context.groupType || 'not specified'}
Budget: ₹${context.budget} (total for all travellers)
Hotel preference: ${context.hotelStyle || 'boutique'}
Dates: ${context.dates ? context.dates : 'NOT PROVIDED — use null for the dates field, do NOT invent specific dates'}
Dietary: ${context.dietary?.join(', ') || 'none specified'}

${scrapedData ? `Live data from web:\n${JSON.stringify(scrapedData, null, 2)}` : ''}

${pastTrips?.length ? `Past trips for context:\n${JSON.stringify(pastTrips.map(t => ({ destination: t.metadata?.destination, hotel: t.metadata?.hotelName, purpose: t.metadata?.purpose })), null, 2)}` : ''}

Generate the complete itinerary JSON now.`;

  try {
    const result = await ai.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      max_tokens: 8192,
      temperature: 0.7
    });

    const text = result.response || '';
    console.log('[Itinerary] AI response length:', text.length, 'first 200 chars:', text.slice(0, 200));

    const itinerary = extractAndRepairJSON(text);
    if (!itinerary) throw new Error('Could not parse itinerary JSON');

    // Validate structure
    if (!itinerary.days || !Array.isArray(itinerary.days) || itinerary.days.length === 0) {
      throw new Error('Itinerary has no days');
    }

    // Validate and fix budget math
    itinerary.tripId = tripId;
    itinerary.budget = fixBudget(itinerary.budget, context.budget);

    // Mark past trip hotels
    if (pastTrips?.length) {
      const pastHotelNames = pastTrips.map(t => t.metadata?.hotelName?.toLowerCase()).filter(Boolean);
      itinerary.days?.forEach(day => {
        if (day.hotel && pastHotelNames.includes(day.hotel.name?.toLowerCase())) {
          day.hotel.fromMemory = true;
        }
      });
    }

    return itinerary;

  } catch (err) {
    console.error('[Itinerary] Generation failed, using fallback:', err.message);
    return buildFallbackItinerary(tripId, context);
  }
}

// Extract JSON from AI text, repairing truncation if needed
function extractAndRepairJSON(text) {
  if (!text) return null;

  // Strip markdown code fences
  text = text.replace(/```(?:json)?\s*/gi, '').replace(/```\s*/g, '');

  // Find outermost JSON object
  const start = text.indexOf('{');
  if (start === -1) return null;

  // Try the full match first
  const fullMatch = text.slice(start);
  try { return JSON.parse(fullMatch); } catch {}

  // Find the last possible closing brace that produces valid JSON
  // Walk backward from end, trying to find the furthest valid parse
  let candidate = fullMatch;
  for (let i = candidate.length - 1; i > start; i--) {
    if (candidate[i] === '}') {
      try {
        const parsed = JSON.parse(candidate.slice(0, i + 1));
        console.log('[Itinerary] Repaired truncated JSON at char', i);
        return parsed;
      } catch {}
    }
  }

  return null;
}

function fixBudget(budget, totalBudget) {
  if (!budget) {
    const total = totalBudget ?? 100000;
    return {
      total,
      flights: Math.round(total * 0.35),
      hotels: Math.round(total * 0.35),
      activities: Math.round(total * 0.15),
      remaining: Math.round(total * 0.15)
    };
  }

  const total = budget.total ?? totalBudget ?? 100000;
  const flights = budget.flights ?? 0;
  const hotels = budget.hotels ?? 0;
  const activities = budget.activities ?? 0;
  const remaining = total - flights - hotels - activities;

  return { total, flights, hotels, activities, remaining: Math.max(0, remaining) };
}

function buildFallbackItinerary(tripId, context) {
  const days = parseInt(context.days) || 3;
  const budget = context.budget || 100000;
  const dest = context.destination || 'Your Destination';

  const itinerary = {
    tripId,
    destination: dest,
    dates: context.dates || null,
    travellers: parseInt(context.travellers) || 1,
    purpose: context.purpose || 'leisure',
    budget: {
      total: budget,
      flights: Math.round(budget * 0.35),
      hotels: Math.round(budget * 0.35),
      activities: Math.round(budget * 0.15),
      remaining: Math.round(budget * 0.15)
    },
    days: []
  };

  for (let i = 1; i <= days; i++) {
    const day = {
      dayNumber: i,
      city: dest,
      weather: {
        tempMin: 22,
        tempMax: 30,
        condition: 'Partly Cloudy',
        tip: 'Comfortable weather for sightseeing'
      },
      hotel: {
        name: `${dest} ${context.hotelStyle || 'Boutique'} Hotel`,
        neighbourhood: 'City Centre',
        style: context.hotelStyle || 'Boutique',
        pricePerNight: Math.round((budget * 0.35) / days),
        bookingUrl: 'https://booking.com',
        address: `City Centre, ${dest}`,
        fromMemory: false
      },
      activities: [
        {
          time: '09:00',
          name: `Morning at ${dest} Old Town`,
          type: 'attraction',
          free: true,
          pricePerPerson: 0,
          address: `Old Town, ${dest}`,
          phone: null,
          reservationUrl: null
        },
        {
          time: '12:00',
          name: 'Local Thali Restaurant',
          type: 'restaurant',
          cuisine: 'Local',
          free: false,
          pricePerPerson: 600,
          address: `Food Street, ${dest}`,
          phone: '+91-98765-43210',
          reservationUrl: null
        },
        {
          time: '15:00',
          name: `${dest} Central Market`,
          type: 'attraction',
          free: true,
          pricePerPerson: 0,
          address: `Central Market, ${dest}`,
          phone: null,
          reservationUrl: null
        },
        {
          time: '18:00',
          name: `${dest} Sunset Viewpoint`,
          type: 'attraction',
          free: true,
          pricePerPerson: 0,
          address: `${dest} Viewpoint`,
          phone: null,
          reservationUrl: null
        },
        {
          time: '20:00',
          name: 'Dinner at Local Restaurant',
          type: 'restaurant',
          cuisine: 'Local',
          free: false,
          pricePerPerson: 800,
          address: `Restaurant Row, ${dest}`,
          phone: '+91-98765-12345',
          reservationUrl: null
        }
      ]
    };

    if (i === 1) {
      // Derive origin airport code from context.origin — never assume a default city
      const originCityMap = { mumbai:'BOM', delhi:'DEL', bangalore:'BLR', bengaluru:'BLR', hyderabad:'HYD', chennai:'MAA', kolkata:'CCU', pune:'PNQ', ahmedabad:'AMD', kochi:'COK', goa:'GOI' };
      const originRaw = (context.origin || '').toLowerCase().trim();
      const originCode = originCityMap[originRaw] || (originRaw ? originRaw.slice(0,3).toUpperCase() : 'TBD');
      const destCode = dest.slice(0, 3).toUpperCase();
      day.flight = {
        airline: 'IndiGo',
        flightNo: '6E 201',
        from: originCode,
        to: destCode,
        dep: '08:00',
        arr: '10:30',
        pricePerPerson: Math.round((budget * 0.35) / (context.travellers || 1)),
        bookingUrl: 'https://skyscanner.com'
      };
      day.airportTransfer = {
        provider: 'Ola Cabs',
        price: 1200,
        bookingUrl: 'https://olacabs.com',
        address: `${dest} Airport`
      };
    }
    // Return flight on last day
    if (i === days) {
      const originCityMap2 = { mumbai:'BOM', delhi:'DEL', bangalore:'BLR', bengaluru:'BLR', hyderabad:'HYD', chennai:'MAA', kolkata:'CCU', pune:'PNQ', ahmedabad:'AMD', kochi:'COK', goa:'GOI' };
      const originRaw2 = (context.origin || '').toLowerCase().trim();
      const originCode2 = originCityMap2[originRaw2] || (originRaw2 ? originRaw2.slice(0,3).toUpperCase() : 'TBD');
      const destCode2 = dest.slice(0, 3).toUpperCase();
      day.returnFlight = {
        airline: 'IndiGo',
        flightNo: '6E 202',
        from: destCode2,
        to: originCode2,
        dep: '17:00',
        arr: '19:30',
        pricePerPerson: Math.round((budget * 0.35) / (context.travellers || 1)),
        bookingUrl: 'https://skyscanner.com'
      };
    }

    itinerary.days.push(day);
  }

  return itinerary;
}

// ─── Edit Itinerary ────────────────────────────────────
export async function editItinerary(ai, currentItinerary, editType, editDetails, context) {
  const systemPrompt = `You are a travel itinerary editor. Apply the requested change to the itinerary.

Return ONLY the modified itinerary JSON (same structure, no explanation).
Keep all unchanged days exactly as they are.
Only modify what was explicitly requested.

Current itinerary: ${JSON.stringify(currentItinerary)}`;

  const userPrompt = `Edit request: ${editDetails}
Edit type: ${editType}
Apply this change and return the complete updated itinerary JSON.`;

  try {
    const result = await ai.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      max_tokens: 8192,
      temperature: 0.3
    });

    const text = result.response || '';
    const updated = extractAndRepairJSON(text);
    if (!updated) throw new Error('No JSON in edit response');

    updated.tripId = currentItinerary.tripId;
    updated.budget = fixBudget(updated.budget, context?.budget || currentItinerary.budget?.total);

    return updated;
  } catch (err) {
    console.error('[Itinerary] Edit failed:', err.message);
    return currentItinerary; // Return unchanged on failure
  }
}
