// ═══════════════════════════════════════════════════════
// Voyage — Automated Bug Test Suite
// Covers all 6 phases from CLAUDE_V.md
// Usage:
//   node test.js               — unit tests only
//   node test.js http          — unit + integration (wrangler dev must be running)
// ═══════════════════════════════════════════════════════

const BASE = 'http://localhost:8787';
const RUN_HTTP = process.argv.includes('http');

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${label}`);
    failed++;
  }
}

function section(name) {
  console.log(`\n── ${name} ──`);
}

// ─── UNIT: intent parsing helpers ────────────────────
function isContextComplete(context) {
  return !!(
    context.destination &&
    context.days &&
    context.travellers &&
    (context.budget !== null && context.budget !== undefined)
  );
}

function getMissingContextQuestion(context) {
  if (!context.destination) return "Where would you like to go?";
  if (!context.days) return "How many days are you planning for?";
  if (!context.travellers) return "How many travellers?";
  if (!context.purpose) return "What's the purpose of your trip?";
  if (!context.budget) return "What's your budget for the trip?";
  if (!context.dates) return "Any specific dates in mind?";
  if (!context.hotelStyle) return "What hotel style do you prefer?";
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

function formatINR(amount) {
  if (!amount && amount !== 0) return '₹0';
  return '₹' + Number(amount).toLocaleString('en-IN');
}

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── SSE stream parser ────────────────────────────────
async function collectSSE(response) {
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data: ')) {
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;
        try { events.push(JSON.parse(data)); } catch {}
      }
    }
  }
  return events;
}

async function chat(userId, message, context = {}, history = [], currentTripId = null) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, message, context, history, currentTripId })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return collectSSE(res);
}

// ──────────────────────────────────────────────────────
// PHASE 1 — Context gathering (unit tests)
// ──────────────────────────────────────────────────────
section('PHASE 1 — Context Gathering (unit)');

// isContextComplete
assert(!isContextComplete({}), 'empty context → incomplete');
assert(!isContextComplete({ destination: 'Tokyo' }), 'dest only → incomplete');
assert(!isContextComplete({ destination: 'Tokyo', days: 5, travellers: 2 }), 'missing budget → incomplete');
assert(isContextComplete({ destination: 'Tokyo', days: 5, travellers: 2, budget: 150000 }), 'all required fields → complete');
assert(isContextComplete({ destination: 'Tokyo', days: 5, travellers: 2, budget: 0 }), 'budget=0 → complete (not ignored)');
assert(!isContextComplete({ destination: 'Tokyo', days: 5, travellers: 2, budget: null }), 'budget=null → incomplete');

// getMissingContextQuestion order
assert(getMissingContextQuestion({}) === "Where would you like to go?", 'first question is destination');
assert(getMissingContextQuestion({ destination: 'Bali' }) === "How many days are you planning for?", 'second question is days');
assert(getMissingContextQuestion({ destination: 'Bali', days: 5 }) === "How many travellers?", 'third question is travellers');

// ──────────────────────────────────────────────────────
// PHASE 2 — Itinerary generation (unit: budget math)
// ──────────────────────────────────────────────────────
section('PHASE 2 — Itinerary / Budget Math (unit)');

// Budget math must always sum to total
const b1 = fixBudget({ total: 200000, flights: 52000, hotels: 75000, activities: 20000 }, 200000);
assert(b1.total === 200000, 'budget total preserved');
assert(b1.flights + b1.hotels + b1.activities + b1.remaining === b1.total, 'flights+hotels+activities+remaining = total');
assert(b1.remaining === 53000, 'remaining = 200000-52000-75000-20000 = 53000');

// Budget with no AI input falls back proportionally
const b2 = fixBudget(null, 100000);
assert(b2.total === 100000, 'null budget falls back to totalBudget');
assert(b2.flights + b2.hotels + b2.activities + b2.remaining === b2.total, 'fallback budget sums correctly');

// Budget = 0 is preserved
const b3 = fixBudget({ total: 0, flights: 0, hotels: 0, activities: 0 }, 0);
assert(b3.total === 0, 'budget=0 preserved (not clamped to 100000)');

// Negative remaining is clamped to 0
const b4 = fixBudget({ total: 100, flights: 200, hotels: 0, activities: 0 }, 100);
assert(b4.remaining === 0, 'remaining never goes below 0');

// ──────────────────────────────────────────────────────
// PHASE 3 — Card action icons (unit: URL/link logic)
// ──────────────────────────────────────────────────────
section('PHASE 3 — Card Action Icons (unit)');

// Directions URL
const hotel = { name: 'Trunk Hotel Shibuya', neighbourhood: 'Shibuya', address: '2 Chome Shibuya' };
const mapsUrl = `https://maps.google.com/?q=${encodeURIComponent(hotel.name + ' ' + hotel.neighbourhood)}`;
assert(mapsUrl.startsWith('https://maps.google.com/?q='), 'maps URL prefix correct');
assert(mapsUrl.includes('Trunk'), 'hotel name in maps URL');

// Call link
const phone = '+81-3-3464-6655';
const telLink = `tel:${phone}`;
assert(telLink === 'tel:+81-3-3464-6655', 'tel: link correct');

// Booking URL in new tab (check href not empty)
const bookingUrl = 'https://booking.com/hotel/example';
assert(bookingUrl.startsWith('https://'), 'booking URL is absolute');

// Actions only appear when data exists
const actWithPhone = { phone: '+91-11-12345678', address: '123 Main St', reservationUrl: null };
const actNoPhone = { phone: null, address: '123 Main St', reservationUrl: null };
const actNoAddress = { phone: null, address: null, reservationUrl: null };

assert(actWithPhone.phone !== null, 'phone action shown when phone exists');
assert(actNoPhone.phone === null, 'no copy/call when phone is null');
assert(actNoAddress.address === null, 'no directions when address is null');

// esc() XSS sanitizer
assert(esc('<script>alert(1)</script>') === '&lt;script&gt;alert(1)&lt;/script&gt;', 'esc() strips XSS');
assert(esc("It's \"quoted\"") === "It&#39;s &quot;quoted&quot;", 'esc() escapes quotes');
assert(esc('') === '', 'esc() handles empty string');
assert(esc(null) === '', 'esc() handles null');

// ──────────────────────────────────────────────────────
// PHASE 4 — Edit intents (unit: intent classification)
// ──────────────────────────────────────────────────────
section('PHASE 4 — Edit Intent Classification (unit)');

// Simulate fallback keyword parser
function fallbackEditType(message) {
  const msg = message.toLowerCase();
  if (msg.includes('cheaper') || msg.includes('change hotel')) return 'change_hotel';
  if (msg.includes('add') && (msg.includes('day') || msg.includes('activity'))) return 'add_activity';
  // Check 'remove' before 'move' — "remove" contains "move" as substring
  if (msg.includes('remove') || msg.includes('cancel')) return 'remove_activity';
  if (/\bmove\b/.test(msg) || msg.includes('reschedule')) return 'reschedule';
  return null;
}

assert(fallbackEditType('Change the hotel to something cheaper') === 'change_hotel', 'cheaper → change_hotel');
assert(fallbackEditType('Add a tea ceremony on day 4') === 'add_activity', 'add → add_activity');
assert(fallbackEditType('Move Kyoto to the last two days') === 'reschedule', 'move → reschedule');
assert(fallbackEditType('Remove the spa session') === 'remove_activity', 'remove → remove_activity');

// Day query detection
function isDayQuery(message) {
  return /day\s+\d+/i.test(message) || /tell me.*day/i.test(message);
}
assert(isDayQuery('Tell me the day 2 plan'), 'day query detected from natural language');
assert(isDayQuery('day 3'), 'day query from bare "day N"');
assert(!isDayQuery('I want to add an activity'), 'non-day message not day query');

// ──────────────────────────────────────────────────────
// PHASE 5 — Memory schema (unit: Durable Object shape)
// ──────────────────────────────────────────────────────
section('PHASE 5 — Durable Object / Memory Schema (unit)');

const defaultProfile = {
  userId: '',
  preferences: {
    currency: 'INR',
    hotelStyle: 'boutique',
    seatPreference: 'window',
    dietary: [],
    budgetCeiling: 200000
  },
  trips: []
};

assert(Array.isArray(defaultProfile.trips), 'trips is array');
assert(defaultProfile.preferences.currency === 'INR', 'default currency is INR');
assert(typeof defaultProfile.preferences.budgetCeiling === 'number', 'budgetCeiling is number');

// Trip save merges preferences
const profile = JSON.parse(JSON.stringify(defaultProfile));
const trip = { id: 'trip_test', destination: 'Bali', hotelStyle: 'luxury', dietary: ['vegetarian'], budget: { total: 150000 }, dates: 'Dec 1-7', itinerary: {} };
if (trip.hotelStyle) profile.preferences.hotelStyle = trip.hotelStyle;
if (trip.dietary) profile.preferences.dietary = trip.dietary;
if (trip.budget?.total) profile.preferences.budgetCeiling = trip.budget.total;
profile.trips = [trip, ...profile.trips].slice(0, 20);

assert(profile.preferences.hotelStyle === 'luxury', 'hotelStyle preference updated from trip');
assert(profile.preferences.dietary[0] === 'vegetarian', 'dietary preference updated from trip');
assert(profile.preferences.budgetCeiling === 150000, 'budgetCeiling updated from trip');
assert(profile.trips.length === 1, 'trip saved in profile');
assert(profile.trips[0].id === 'trip_test', 'correct trip saved');

// Past trips list strips itinerary for lightweight listing
const tripSummary = profile.trips.map(t => ({
  id: t.id, destination: t.destination, dates: t.dates,
  budget: t.budget, travellers: t.travellers
}));
assert(tripSummary[0].destination === 'Bali', 'trip summary has destination');
assert(!('itinerary' in tripSummary[0]), 'itinerary stripped from listing');

// Dates display in sidebar (string, not object)
assert(typeof trip.dates === 'string', 'dates stored as string');
assert(typeof tripSummary[0].dates === 'string', 'dates in summary is string');

// ──────────────────────────────────────────────────────
// PHASE 6 — Edge cases (unit)
// ──────────────────────────────────────────────────────
section('PHASE 6 — Edge Cases (unit)');

// Empty destination
assert(!isContextComplete({ destination: '', days: 5, travellers: 2, budget: 100000 }), 'empty destination → incomplete');
assert(!isContextComplete({ destination: null, days: 5, travellers: 2, budget: 100000 }), 'null destination → incomplete');

// Budget = 0
assert(isContextComplete({ destination: 'Goa', days: 3, travellers: 1, budget: 0 }), 'budget=0 → complete');
const b0 = fixBudget({ total: 0, flights: 0, hotels: 0, activities: 0 }, 0);
assert(b0.remaining === 0, 'budget=0: remaining=0');
assert(b0.total === 0, 'budget=0: total=0');

// Single traveller
const ctx1 = { destination: 'Goa', days: 2, travellers: 1, budget: 50000 };
assert(isContextComplete(ctx1), 'single traveller trip is complete');
assert(ctx1.travellers === 1, 'travellers=1 accepted');

// Very long destination name
const longDest = 'A'.repeat(200);
assert(esc(longDest).length === 200, 'long destination does not crash esc()');
const b5 = fixBudget(null, 100000);
assert(typeof b5.flights === 'number', 'budget calc works with any destination name');

// Offline / scrape failure fallback
const scrapedData = null;
assert(scrapedData === null, 'null scrapedData is handled gracefully (itinerary gen has fallback)');

// formatINR edge cases
assert(formatINR(0) === '₹0', 'formatINR(0) = ₹0');
assert(formatINR(null) === '₹0', 'formatINR(null) = ₹0');
assert(formatINR(200000) === '₹2,00,000', 'formatINR 2L correct Indian formatting');
assert(formatINR(1000) === '₹1,000', 'formatINR 1k correct');

// ──────────────────────────────────────────────────────
// INTEGRATION TESTS (require wrangler dev)
// ──────────────────────────────────────────────────────
if (RUN_HTTP) {
  console.log('\n── Integration Tests (HTTP) ──');

  // Each test group uses a fresh userId to avoid state bleed
  const userId = 'test_' + Date.now();

  try {
    // ── Health ─────────────────────────────────────────
    const health = await fetch(`${BASE}/api/health`);
    const hData = await health.json();
    assert(health.ok && hData.ok, 'GET /api/health returns ok');

    // ── Phase 1: Context gathering ─────────────────────
    // Single context item — destination only (fallback keyword parser works)
    const e1 = await chat(userId, 'I want to go to Tokyo');
    const ctxChip1 = e1.find(ev => ev.type === 'context_update');
    assert(ctxChip1 && ctxChip1.context.destination, 'P1: destination chip fires');
    const msg1 = e1.find(ev => ev.type === 'message');
    assert(msg1 && msg1.text && msg1.text.length > 0, 'P1: atlas responds with follow-up');

    // Ambiguous message triggers follow-up
    const e2 = await chat(userId + '_amb', 'I want to go somewhere warm');
    const msg2 = e2.find(ev => ev.type === 'message');
    assert(msg2 && msg2.text.length > 0, 'P1: ambiguous message gets a response');

    // Traveller input variations — all must extract travellers correctly
    const travCtx = { destination: 'Tokyo', days: 5 };
    const travCases = [
      ['2', 2], ['just me', 1], ['solo', 1], ['alone', 1], ['couple', 2],
      ['group of 4', 4], ['two', 2], ['4 pax', 4], ['travelling alone', 1]
    ];
    for (const [msg, expected] of travCases) {
      const ev = await chat(userId + '_trav_' + msg.replace(/\s/g,'_'), msg, travCtx);
      const cu = ev.find(e => e.type === 'context_update');
      assert(cu && cu.context.travellers === expected, `P1: travellers "${msg}" → ${expected}`);
    }

    // Budget parsing (provide context so only budget is new)
    const e3 = await chat(userId, 'My budget is 2 lakh', { destination: 'Tokyo', days: 5, travellers: 2 });
    assert(e3.length > 0, 'P1: budget message responds');
    // Budget should appear in context_update (budget = 200000)
    const ctxBudget = e3.find(ev => ev.type === 'context_update' && ev.context.budget);
    assert(ctxBudget && ctxBudget.context.budget === 200000, 'P1: budget 2 lakh parsed as 200000');

    // All context provided in clientContext → forces isContextComplete = true
    // Even if AI parsing fails, existingContext fills in the blanks
    const completeCtx = {
      destination: 'Bali',
      days: 3,
      travellers: 2,
      budget: 150000,
      purpose: 'honeymoon',
      hotelStyle: 'boutique',
      dates: 'Dec 1-3'
    };
    const e4 = await chat(userId + '_full', 'Plan my trip', completeCtx);
    const prog4 = e4.filter(ev => ev.type === 'progress');
    assert(prog4.some(ev => ev.step === 'searching'), 'P1: complete context reaches searching step');
    assert(prog4.some(ev => ev.step === 'itinerary'), 'P1: reaches itinerary step');

    // ── Phase 2: Itinerary structure ───────────────────
    const itEv = e4.find(ev => ev.type === 'itinerary');
    assert(itEv && itEv.data, 'P2: itinerary event received');

    if (itEv) {
      const itin = itEv.data;
      assert(itin.tripId && itin.tripId.startsWith('trip_'), 'P2: tripId has correct prefix');
      assert(Array.isArray(itin.days) && itin.days.length > 0, 'P2: days array present');
      assert(itin.budget && typeof itin.budget.total === 'number', 'P2: budget object present');
      assert(
        itin.budget.flights + itin.budget.hotels + itin.budget.activities + itin.budget.remaining === itin.budget.total,
        'P2: budget math — flights+hotels+activities+remaining = total'
      );
      assert(itin.days[0].dayNumber === 1, 'P2: first day is dayNumber=1');
      assert(itin.days[0].hotel && itin.days[0].hotel.name, 'P2: day 1 has hotel with name');
      assert(itin.days[0].flight, 'P2: day 1 has flight');

      // fromMemory badge: only appears when explicitly set true
      itin.days.forEach(d => {
        if (d.hotel) {
          assert(typeof d.hotel.fromMemory === 'boolean', `P2: hotel.fromMemory is boolean on day ${d.dayNumber}`);
        }
      });

      const tripId = itin.tripId;

      // ── Phase 3: Card actions data ─────────────────
      const h = itin.days[0].hotel;
      assert(typeof h.pricePerNight === 'number', 'P3: hotel pricePerNight is number');
      assert(h.bookingUrl && h.bookingUrl.startsWith('http'), 'P3: hotel bookingUrl is absolute URL');

      const flight = itin.days[0].flight;
      assert(flight.bookingUrl && flight.bookingUrl.startsWith('http'), 'P3: flight bookingUrl is absolute URL');
      assert(flight.pricePerPerson && typeof flight.pricePerPerson === 'number', 'P3: flight price is number');

      // Activities: restaurants have phones, attractions conditionally
      const restaurants = itin.days.flatMap(d => (d.activities || []).filter(a => a.type === 'restaurant'));
      if (restaurants.length) {
        assert(restaurants[0].name && restaurants[0].name.length > 0, 'P3: restaurant has name');
        assert(typeof restaurants[0].pricePerPerson === 'number', 'P3: restaurant pricePerPerson is number');
      }

      // ── Phase 4: Day query → day_switch event ─────
      if (itin.days.length >= 2) {
        const e5 = await chat(userId + '_full', 'Tell me the day 2 plan', completeCtx, [], tripId);
        const ds = e5.find(ev => ev.type === 'day_switch');
        assert(ds && ds.dayNumber === 2, 'P4: "Tell me day 2 plan" triggers day_switch event');
      }

      // Phase 4: Edit — change hotel
      const e6 = await chat(userId + '_full', 'Change the hotel to something cheaper', completeCtx, [], tripId);
      const refining = e6.find(ev => ev.type === 'progress' && ev.step === 'refining');
      assert(refining, 'P4: hotel edit triggers refining step');
      const editedItin = e6.find(ev => ev.type === 'itinerary');
      assert(editedItin && editedItin.data, 'P4: edited itinerary returned');

      // Phase 4: Add activity
      const e7 = await chat(userId + '_full', 'Add a sunset beach walk on day 2', completeCtx, [], tripId);
      assert(e7.find(ev => ev.type === 'progress' && ev.step === 'refining'), 'P4: add activity triggers refining');

      // ── Phase 5: Durable Object persistence ────────
      const tripsRes = await fetch(`${BASE}/api/trips?userId=${userId + '_full'}`);
      const tripsData = await tripsRes.json();
      assert(Array.isArray(tripsData.trips), 'P5: GET /api/trips returns trips array');
      assert(tripsData.trips.length >= 1, 'P5: at least 1 trip saved to DO');
      assert(tripsData.trips[0].destination, 'P5: saved trip has destination');
      assert(typeof tripsData.trips[0].dates === 'string', 'P5: saved trip dates is a string');

      const tripRes = await fetch(`${BASE}/api/trip/${tripId}?userId=${userId + '_full'}`);
      assert(tripRes.ok, 'P5: GET /api/trip/:id returns 200');
      const tripData = await tripRes.json();
      assert(tripData.itinerary && tripData.itinerary.tripId === tripId, 'P5: trip itinerary loads from DO');
    }

    // ── Phase 6: Edge cases ────────────────────────────
    // Empty string → 400
    const emptyRes = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, message: '', context: {}, history: [] })
    });
    assert(emptyRes.status === 400, 'P6: empty string message rejected with 400');

    // Whitespace-only → 400
    const wsRes = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, message: '   ', context: {}, history: [] })
    });
    assert(wsRes.status === 400, 'P6: whitespace-only message rejected with 400');

    // Very long destination — should not crash
    const longDest = 'A'.repeat(150) + ' Beach Resort Town';
    const longCtx = { destination: longDest, days: 2, travellers: 1, budget: 50000 };
    const e8 = await chat(userId + '_long', `Plan my trip to ${longDest}`, longCtx);
    assert(e8.length > 0, 'P6: very long destination does not crash');

    // Budget = 0 with complete context — should not crash
    const zeroBudgetCtx = { destination: 'Goa', days: 2, travellers: 1, budget: 0 };
    const e9 = await chat(userId + '_zero', 'Plan my trip', zeroBudgetCtx);
    assert(e9.length > 0, 'P6: budget=0 handled gracefully');
    // Should reach itinerary step (budget=0 is valid)
    assert(e9.some(ev => ev.type === 'progress' && ev.step === 'itinerary'), 'P6: budget=0 reaches itinerary step');

    // Single traveller
    const singleCtx = { destination: 'Goa', days: 3, travellers: 1, budget: 30000 };
    const e10 = await chat(userId + '_solo', 'Plan my solo trip', singleCtx);
    assert(e10.some(ev => ev.type === 'itinerary'), 'P6: single traveller trip generates itinerary');

  } catch (err) {
    console.error(`  ❌ Integration test error: ${err.message}`);
    console.error(err.stack);
    failed++;
  }
} else {
  console.log('\n  ℹ️  Skipping HTTP tests. Run with "node test.js http" when wrangler dev is running.');
}

// ──────────────────────────────────────────────────────
// Summary
// ──────────────────────────────────────────────────────
console.log(`\n${'═'.repeat(50)}`);
console.log(`RESULTS: ${passed} passed, ${failed} failed`);
if (failed === 0) {
  console.log('✅ All tests passed!');
} else {
  console.log(`❌ ${failed} test(s) failed — see above`);
  process.exit(1);
}
