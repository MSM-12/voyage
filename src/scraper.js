// ═══════════════════════════════════════════════════════
// Scraper — Browser Rendering powered
// Fetches live hotel, restaurant, attraction data
// Results cached in KV for 24 hours
// ═══════════════════════════════════════════════════════

const CACHE_TTL = 86400; // 24 hours

export async function scrapeDestination(browser, kv, ai, destination, hotelStyle) {
  if (!destination) return null;

  const cacheKey = `scrape_${destination.toLowerCase().replace(/\s+/g, '_')}_${hotelStyle || 'boutique'}`;

  // Check KV cache first
  try {
    const cached = await kv.get(cacheKey, 'json');
    if (cached) {
      console.log(`[Scraper] Cache hit for ${destination}`);
      return cached;
    }
  } catch {}

  // If Browser Rendering is not available, fall back to AI-generated data
  if (!browser) {
    console.log(`[Scraper] Browser Rendering not available, using AI fallback for ${destination}`);
    return await aiFallbackData(ai, destination, hotelStyle);
  }

  try {
    const results = await Promise.allSettled([
      scrapeHotels(browser, destination, hotelStyle),
      scrapeRestaurants(browser, destination),
      scrapeAttractions(browser, destination),
      scrapeTravelTips(browser, destination)
    ]);

    const data = {
      hotels: results[0].status === 'fulfilled' ? results[0].value : [],
      restaurants: results[1].status === 'fulfilled' ? results[1].value : [],
      attractions: results[2].status === 'fulfilled' ? results[2].value : [],
      tips: results[3].status === 'fulfilled' ? results[3].value : [],
      destination,
      scrapedAt: new Date().toISOString()
    };

    // Cache results
    try {
      await kv.put(cacheKey, JSON.stringify(data), { expirationTtl: CACHE_TTL });
    } catch {}

    return data;
  } catch (err) {
    console.error('[Scraper] Error:', err);
    return await aiFallbackData(ai, destination, hotelStyle);
  }
}

async function scrapeHotels(browser, destination, style) {
  const url = `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(destination)}&lang=en-gb`;

  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 15000 });

    const hotels = await page.evaluate(() => {
      const items = document.querySelectorAll('[data-testid="property-card"]');
      return Array.from(items).slice(0, 5).map(item => {
        const nameEl = item.querySelector('[data-testid="title"]');
        const priceEl = item.querySelector('[data-testid="price-and-discounted-price"]');
        const reviewEl = item.querySelector('[data-testid="review-score"]');
        const linkEl = item.querySelector('a[data-testid="title-link"]');

        return {
          name: nameEl?.textContent?.trim() || 'Hotel',
          pricePerNight: parseInt(priceEl?.textContent?.replace(/[^0-9]/g, '') || '5000'),
          rating: parseFloat(reviewEl?.textContent?.trim() || '0'),
          bookingUrl: linkEl?.href || 'https://booking.com',
          style: 'Boutique'
        };
      }).filter(h => h.name && h.name !== 'Hotel');
    });

    await page.close();
    return hotels;
  } catch {
    return [];
  }
}

async function scrapeRestaurants(browser, destination) {
  const url = `https://www.tripadvisor.com/Restaurants-g${destination.replace(/\s/g, '+')}.html`;

  try {
    const page = await browser.newPage();
    await page.goto(`https://www.zomato.com/${destination.toLowerCase().replace(/\s+/g, '-')}/restaurants`, {
      waitUntil: 'networkidle2',
      timeout: 15000
    });

    const restaurants = await page.evaluate(() => {
      const cards = document.querySelectorAll('[class*="restaurant-"]');
      return Array.from(cards).slice(0, 5).map(card => ({
        name: card.querySelector('h3, h4, [class*="name"]')?.textContent?.trim() || 'Restaurant',
        cuisine: card.querySelector('[class*="cuisine"]')?.textContent?.trim() || 'Local',
        pricePerPerson: 800,
        phone: null,
        reservationUrl: null
      })).filter(r => r.name && r.name !== 'Restaurant');
    });

    await page.close();
    return restaurants;
  } catch {
    return [];
  }
}

async function scrapeAttractions(browser, destination) {
  try {
    const page = await browser.newPage();
    await page.goto(`https://en.wikipedia.org/wiki/Tourism_in_${destination.replace(/\s+/g, '_')}`, {
      waitUntil: 'networkidle2',
      timeout: 15000
    });

    const attractions = await page.evaluate(() => {
      const links = document.querySelectorAll('.mw-parser-output a[href*="/wiki/"]');
      const seen = new Set();
      return Array.from(links).slice(0, 15).filter(a => {
        const name = a.textContent?.trim();
        if (!name || seen.has(name) || name.length < 3 || name.length > 50) return false;
        seen.add(name);
        return true;
      }).slice(0, 5).map(a => ({
        name: a.textContent?.trim(),
        type: 'attraction',
        free: true,
        pricePerPerson: 0,
        address: null,
        phone: null,
        reservationUrl: null
      }));
    });

    await page.close();
    return attractions;
  } catch {
    return [];
  }
}

async function scrapeTravelTips(browser, destination) {
  try {
    const page = await browser.newPage();
    await page.goto(`https://www.lonelyplanet.com/${destination.toLowerCase().replace(/\s+/g, '-')}`, {
      waitUntil: 'networkidle2',
      timeout: 15000
    });

    const tips = await page.evaluate(() => {
      const paras = document.querySelectorAll('p');
      return Array.from(paras).slice(0, 5).map(p => p.textContent?.trim()).filter(t => t && t.length > 50 && t.length < 300);
    });

    await page.close();
    return tips.slice(0, 3);
  } catch {
    return [];
  }
}

// AI fallback when Browser Rendering is unavailable
async function aiFallbackData(ai, destination, hotelStyle) {
  if (!ai) return null;

  try {
    const result = await ai.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: [
        {
          role: 'system',
          content: `Generate realistic travel data for ${destination}. Return ONLY valid JSON:
{
  "hotels": [{"name": "string", "neighbourhood": "string", "pricePerNight": number, "style": "string", "bookingUrl": "https://booking.com", "rating": number}],
  "restaurants": [{"name": "string", "cuisine": "string", "pricePerPerson": number, "phone": "string", "address": "string"}],
  "attractions": [{"name": "string", "address": "string", "free": boolean, "pricePerPerson": number, "openingHours": "string"}],
  "tips": ["string"]
}
All prices in Indian Rupees. Hotel style preference: ${hotelStyle || 'boutique'}. Return 4-5 items per category.`
        },
        { role: 'user', content: `Generate travel data for ${destination}` }
      ],
      max_tokens: 1024,
      temperature: 0.5
    });

    const text = result.response || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    return { ...JSON.parse(jsonMatch[0]), destination, scrapedAt: new Date().toISOString() };
  } catch {
    return null;
  }
}
