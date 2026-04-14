// ═══════════════════════════════════════════════════════
// Vectorize — Semantic trip memory
// Embeds trips and queries for "like Kyoto but warmer" matching
// ═══════════════════════════════════════════════════════

export async function indexTrip(ai, vectorize, trip) {
  if (!vectorize || !ai || !trip) return;

  try {
    const text = buildTripText(trip);
    const embedding = await getEmbedding(ai, text);

    if (!embedding) return;

    await vectorize.upsert([{
      id: `trip_${trip.tripId || trip.id}`,
      values: embedding,
      metadata: {
        type: 'trip',
        destination: trip.destination || '',
        hotelName: trip.days?.[0]?.hotel?.name || '',
        hotelStyle: trip.days?.[0]?.hotel?.style || '',
        purpose: trip.purpose || '',
        rating: 5,
        budget: trip.budget?.total || 0,
        travellers: trip.travellers || 1,
        dates: trip.dates || '',
        userId: trip.userId || ''
      }
    }]);

  } catch (err) {
    console.error('[Vectorize] Index error:', err);
  }
}

export async function findSimilarTrips(ai, vectorize, query, userId, topK = 3) {
  if (!vectorize || !ai || !query) return [];

  try {
    const embedding = await getEmbedding(ai, query);
    if (!embedding) return [];

    const results = await vectorize.query(embedding, {
      topK,
      filter: userId ? { userId } : undefined,
      returnMetadata: true
    });

    return (results.matches || [])
      .filter(m => m.score > 0.6)
      .map(m => ({
        id: m.id,
        score: m.score,
        metadata: m.metadata
      }));

  } catch (err) {
    console.error('[Vectorize] Query error:', err);
    return [];
  }
}

async function getEmbedding(ai, text) {
  try {
    const result = await ai.run('@cf/baai/bge-base-en-v1.5', {
      text: [text.slice(0, 512)] // BGE model has 512 token limit
    });
    return result?.data?.[0] || null;
  } catch (err) {
    console.error('[Vectorize] Embedding error:', err);
    return null;
  }
}

function buildTripText(trip) {
  const parts = [
    trip.destination,
    trip.purpose,
    `${trip.travellers} travellers`,
    trip.days?.[0]?.hotel?.name,
    trip.days?.[0]?.hotel?.style,
    trip.days?.[0]?.hotel?.neighbourhood,
    `budget ${trip.budget?.total}`,
    trip.dates
  ].filter(Boolean);

  return parts.join(', ');
}
