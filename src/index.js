// Weather relay: answers the Weather app's air-quality requests from AirNow, so the AirNow key
// lives here as a Cloudflare secret and never ships in the app.
//
// GET /airquality?lat=<latitude>&lon=<longitude>
//   -> AirNow's "current forecast" records for the area, exactly as AirNow sends them.
// GET /health -> {"ok": true}
//
// The location is rounded to about 11 km before it is used. AirNow forecasts by reporting area
// (a city or region), so nearby users share one cached answer, which keeps the key far below
// AirNow's hourly limit. Nothing is logged or stored apart from that short-lived cache.

const AIRNOW = 'https://www.airnowapi.org/aq/forecast/current/';
/// One decimal degree is about 11 km: finer than a reporting area, coarse enough to share.
const ROUND_DEGREES = 0.1;
/// AirNow issues forecasts once a day; an hour keeps a new issue from waiting long.
const CACHE_SECONDS = 3600;
const TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 256 * 1024;
/// AirNow covers the United States, Canada and Mexico; anything else is refused.
const BOUNDS = { minLat: 10, maxLat: 75, minLon: -180, maxLon: -50 };

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(status, body, extraHeaders = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

/// The rounded location for a request, or a RelayError(400).
export function parseLocation(params) {
  const lat = Number(params.get('lat'));
  const lon = Number(params.get('lon'));
  if (!params.has('lat') || !params.has('lon') || !Number.isFinite(lat) || !Number.isFinite(lon))
    throw new RelayError(400, 'lat and lon are required');
  if (lat < BOUNDS.minLat || lat > BOUNDS.maxLat || lon < BOUNDS.minLon || lon > BOUNDS.maxLon)
    throw new RelayError(400, 'outside the area AirNow covers');
  const round = (v) => (Math.round(v / ROUND_DEGREES) * ROUND_DEGREES).toFixed(1);
  return { lat: round(lat), lon: round(lon) };
}

/// Recent answers held in memory by this copy of the relay. Cloudflare runs several copies, so
/// the Cache API below is shared where it is available (it needs a custom domain).
export class MemoryCache {
  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(key, now = Date.now()) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expires <= now) {
      this.entries.delete(key);
      return null;
    }
    return entry.body;
  }

  set(key, body, ttlMs, now = Date.now()) {
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key, { body, expires: now + ttlMs });
  }
}

/// Fixed-window limit per client address, held in memory for the current window only.
export class RateLimiter {
  constructor(limit = 60, windowMs = 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.windowStart = 0;
    this.counts = new Map();
  }

  allow(key, now = Date.now()) {
    if (now - this.windowStart >= this.windowMs) {
      this.windowStart = now;
      this.counts.clear();
    }
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count <= this.limit;
  }
}

async function readLimited(response) {
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) throw new RelayError(502, 'AirNow answer is too large');
  return text;
}

/// Asks AirNow for the forecast at a rounded location. @returns the JSON text AirNow sent.
export async function fetchAirNow(location, key, fetchFn = fetch) {
  const url = `${AIRNOW}?format=application/json&latitude=${location.lat}&longitude=${location.lon}` +
    `&API_KEY=${encodeURIComponent(key)}`;
  let response;
  try {
    response = await fetchFn(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Weather relay (https://github.com/jawsh207/weather-relay)' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new RelayError(504, 'AirNow did not answer');
  }
  // AirNow's own error text can repeat the request URL, which holds the key, so it is never
  // passed on.
  if (response.status === 429) throw new RelayError(503, 'AirNow hourly limit reached');
  if (response.status === 401 || response.status === 403) throw new RelayError(503, 'AirNow refused the relay key');
  if (!response.ok) throw new RelayError(502, `AirNow answered ${response.status}`);
  const text = await readLimited(response);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RelayError(502, 'AirNow answer is not JSON');
  }
  if (!Array.isArray(parsed)) throw new RelayError(502, 'AirNow answer is not a list of records');
  return text;
}

/**
 * Handles one request. [env] holds AIRNOW_API_KEY; [deps] lets the tests replace fetch, the
 * caches and the clock.
 */
export async function handleRequest(request, env, deps = {}) {
  const { fetchFn = fetch, memory, sharedCache = null, now = Date.now() } = deps;
  const url = new URL(request.url);
  if (request.method !== 'GET') return json(405, { error: 'use GET' });
  if (url.pathname === '/health') return json(200, { ok: true });
  if (url.pathname !== '/airquality') return json(404, { error: 'not found' });

  const key = env?.AIRNOW_API_KEY;
  if (!key) return json(503, { error: 'relay has no AirNow key' });

  try {
    const location = parseLocation(url.searchParams);
    const cacheKey = `https://weather-relay.cache/airquality?lat=${location.lat}&lon=${location.lon}`;
    const cachedHeaders = { 'Cache-Control': `public, max-age=${CACHE_SECONDS}` };

    const inMemory = memory?.get(cacheKey, now);
    if (inMemory !== null && inMemory !== undefined) return json(200, inMemory, { ...cachedHeaders, 'X-Cache': 'memory' });

    if (sharedCache) {
      const hit = await sharedCache.match(cacheKey);
      if (hit) {
        const body = await hit.text();
        memory?.set(cacheKey, body, CACHE_SECONDS * 1000, now);
        return json(200, body, { ...cachedHeaders, 'X-Cache': 'shared' });
      }
    }

    const body = await fetchAirNow(location, key, fetchFn);
    memory?.set(cacheKey, body, CACHE_SECONDS * 1000, now);
    if (sharedCache) {
      try {
        await sharedCache.put(cacheKey, json(200, body, cachedHeaders));
      } catch {
        // The shared cache is a bonus; the answer is still good without it.
      }
    }
    return json(200, body, { ...cachedHeaders, 'X-Cache': 'miss' });
  } catch (e) {
    if (e instanceof RelayError) return json(e.status, { error: e.message });
    return json(500, { error: 'internal error' });
  }
}

const memory = new MemoryCache();
const limiter = new RateLimiter(60, 60_000);

export default {
  async fetch(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') ?? '';
    if (!limiter.allow(ip)) return json(429, { error: 'too many requests' });
    const sharedCache = typeof caches !== 'undefined' ? caches.default : null;
    return handleRequest(request, env, { memory, sharedCache });
  },
};
