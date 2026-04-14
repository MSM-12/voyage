// ═══════════════════════════════════════════════════════
// VoyageUser — Durable Object (one per user)
// Stores user preferences, past trips, and current state
// ═══════════════════════════════════════════════════════

export class VoyageUser {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === 'GET' && path === '/profile') {
        return this.getProfile();
      }
      if (request.method === 'GET' && path === '/trips') {
        return this.getTrips();
      }
      if (request.method === 'GET' && path.startsWith('/trip/')) {
        const tripId = path.slice(6);
        return this.getTrip(tripId);
      }
      if (request.method === 'POST' && path === '/save-trip') {
        const body = await request.json();
        return this.saveTrip(body);
      }
      if (request.method === 'POST' && path === '/update-preferences') {
        const body = await request.json();
        return this.updatePreferences(body);
      }
      if (request.method === 'POST' && path === '/update-trip') {
        const body = await request.json();
        return this.updateTrip(body);
      }

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  async getProfile() {
    const profile = await this.state.storage.get('profile') || this.defaultProfile();
    return this.jsonResponse(profile);
  }

  async getTrips() {
    const profile = await this.state.storage.get('profile') || this.defaultProfile();
    const trips = (profile.trips || []).map(t => ({
      id: t.id,
      destination: t.destination,
      dates: t.dates,
      travellers: t.travellers,
      purpose: t.purpose,
      budget: t.budget,
      createdAt: t.createdAt
    }));
    return this.jsonResponse({ trips });
  }

  async getTrip(tripId) {
    const profile = await this.state.storage.get('profile') || this.defaultProfile();
    const trip = (profile.trips || []).find(t => t.id === tripId);
    if (!trip) {
      return new Response(JSON.stringify({ error: 'Trip not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return this.jsonResponse({ trip, itinerary: trip.itinerary });
  }

  async saveTrip(body) {
    const { trip } = body;
    if (!trip || !trip.id) {
      return new Response(JSON.stringify({ error: 'Invalid trip data' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let profile = await this.state.storage.get('profile') || this.defaultProfile();

    // Update preferences from trip
    if (trip.hotelStyle) profile.preferences.hotelStyle = trip.hotelStyle;
    if (trip.dietary) profile.preferences.dietary = trip.dietary;
    if (trip.budget?.total) profile.preferences.budgetCeiling = trip.budget.total;

    // Add or update trip
    const existingIdx = (profile.trips || []).findIndex(t => t.id === trip.id);
    if (existingIdx >= 0) {
      profile.trips[existingIdx] = trip;
    } else {
      profile.trips = [trip, ...(profile.trips || [])].slice(0, 20); // Keep last 20 trips
    }

    await this.state.storage.put('profile', profile);
    return this.jsonResponse({ ok: true, profile });
  }

  async updateTrip(body) {
    const { tripId, updates } = body;
    let profile = await this.state.storage.get('profile') || this.defaultProfile();
    const idx = (profile.trips || []).findIndex(t => t.id === tripId);
    if (idx >= 0) {
      profile.trips[idx] = { ...profile.trips[idx], ...updates };
      await this.state.storage.put('profile', profile);
    }
    return this.jsonResponse({ ok: true });
  }

  async updatePreferences(prefs) {
    let profile = await this.state.storage.get('profile') || this.defaultProfile();
    profile.preferences = { ...profile.preferences, ...prefs };
    await this.state.storage.put('profile', profile);
    return this.jsonResponse({ ok: true, preferences: profile.preferences });
  }

  defaultProfile() {
    return {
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
  }

  jsonResponse(data) {
    return new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
