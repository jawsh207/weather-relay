import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, MemoryCache, parseLocation, RateLimiter } from '../src/index.js';

const RECORDS = JSON.stringify([
  { dateIssue: '2026-12-14', dateForecast: '2026-12-14', reportingArea: 'Boston', stateCode: 'MA',
    parameterName: 'PM2.5', aqi: 42, categoryNumber: 1, categoryName: 'Good' },
]);
const ENV = { AIRNOW_API_KEY: 'SECRET-KEY' };

function fakeAirNow(answer = () => new Response(RECORDS, { status: 200 })) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return answer(url);
  };
  return { fetchFn, calls };
}

const req = (path, init) => new Request('https://weather-relay.example' + path, init);

test('forwards a rounded location with the key and returns AirNow records', async () => {
  const { fetchFn, calls } = fakeAirNow();
  const res = await handleRequest(req('/airquality?lat=42.3601&lon=-71.0589'), ENV, { fetchFn, memory: new MemoryCache() });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), RECORDS);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /latitude=42\.4&longitude=-71\.1&API_KEY=SECRET-KEY$/);
  assert.equal(res.headers.get('x-cache'), 'miss');
});

test('nearby requests share the cached answer', async () => {
  const { fetchFn, calls } = fakeAirNow();
  const memory = new MemoryCache();
  await handleRequest(req('/airquality?lat=42.36&lon=-71.06'), ENV, { fetchFn, memory, now: 0 });
  const second = await handleRequest(req('/airquality?lat=42.38&lon=-71.09'), ENV, { fetchFn, memory, now: 1000 });
  assert.equal(second.headers.get('x-cache'), 'memory');
  assert.equal(calls.length, 1);
  // After an hour the answer is fetched again.
  await handleRequest(req('/airquality?lat=42.36&lon=-71.06'), ENV, { fetchFn, memory, now: 3_600_001 });
  assert.equal(calls.length, 2);
});

test('uses the shared cache when there is one', async () => {
  const store = new Map();
  const sharedCache = {
    match: async (k) => (store.has(k) ? new Response(store.get(k)) : undefined),
    put: async (k, r) => store.set(k, await r.text()),
  };
  const { fetchFn, calls } = fakeAirNow();
  await handleRequest(req('/airquality?lat=40.71&lon=-74.0'), ENV, { fetchFn, memory: new MemoryCache(), sharedCache });
  const res = await handleRequest(req('/airquality?lat=40.71&lon=-74.0'), ENV, { fetchFn, memory: new MemoryCache(), sharedCache });
  assert.equal(res.headers.get('x-cache'), 'shared');
  assert.equal(calls.length, 1);
});

test('never repeats the key, even in errors', async () => {
  for (const [status, expected] of [[401, 503], [403, 503], [429, 503], [500, 502]]) {
    const { fetchFn } = fakeAirNow((url) => new Response(`error for ${url}`, { status }));
    const res = await handleRequest(req('/airquality?lat=42&lon=-71'), ENV, { fetchFn, memory: new MemoryCache() });
    assert.equal(res.status, expected);
    assert.doesNotMatch(await res.text(), /SECRET-KEY/);
  }
});

test('reports timeouts and answers that are not records', async () => {
  const timeout = { fetchFn: async () => { throw new DOMException('timed out', 'TimeoutError'); } };
  assert.equal((await handleRequest(req('/airquality?lat=42&lon=-71'), ENV, { ...timeout, memory: new MemoryCache() })).status, 504);
  for (const body of ['<html>', '{"error":"x"}']) {
    const { fetchFn } = fakeAirNow(() => new Response(body, { status: 200 }));
    assert.equal((await handleRequest(req('/airquality?lat=42&lon=-71'), ENV, { fetchFn, memory: new MemoryCache() })).status, 502);
  }
});

test('refuses bad requests without calling AirNow', async () => {
  const { fetchFn, calls } = fakeAirNow();
  const deps = { fetchFn, memory: new MemoryCache() };
  for (const path of ['/airquality', '/airquality?lat=42', '/airquality?lat=x&lon=y', '/airquality?lat=51.5&lon=-0.1', '/airquality?lat=-33&lon=151']) {
    assert.equal((await handleRequest(req(path), ENV, deps)).status, 400, path);
  }
  assert.equal((await handleRequest(req('/other'), ENV, deps)).status, 404);
  assert.equal((await handleRequest(req('/airquality?lat=42&lon=-71', { method: 'POST' }), ENV, deps)).status, 405);
  assert.equal((await handleRequest(req('/airquality?lat=42&lon=-71'), {}, deps)).status, 503);
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await handleRequest(req('/health'), ENV, deps)).json(), { ok: true });
});

test('location rounding', () => {
  assert.deepEqual(parseLocation(new URLSearchParams('lat=42.3601&lon=-71.0589')), { lat: '42.4', lon: '-71.1' });
  assert.deepEqual(parseLocation(new URLSearchParams('lat=21.3069&lon=-157.8583')), { lat: '21.3', lon: '-157.9' });
});

test('rate limiter and memory cache limits', () => {
  const limiter = new RateLimiter(2, 1000);
  assert.ok(limiter.allow('a', 0) && limiter.allow('a', 1));
  assert.ok(!limiter.allow('a', 2));
  assert.ok(limiter.allow('a', 1000));
  const memory = new MemoryCache(2);
  memory.set('a', '1', 100, 0);
  memory.set('b', '2', 100, 0);
  memory.set('c', '3', 100, 0);
  assert.equal(memory.get('a', 1), null);
  assert.equal(memory.get('c', 1), '3');
});
