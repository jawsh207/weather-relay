# Weather relay

A small Cloudflare Worker for the [Weather](https://github.com/jawsh207/Weather) app. The app's air
quality comes from the EPA's AirNow service, which needs a key. Instead of building that key into
the app, where anyone with the APK could read it, the app asks this relay, and the relay asks
AirNow with the key it keeps as a Cloudflare secret.

## What it does

`GET /airquality?lat=42.36&lon=-71.06` returns AirNow's current forecast records for that area,
exactly as AirNow sends them, so the app reads them the same way as before.

- **Shared, short-lived cache.** The location is rounded to about 11 km (one decimal degree).
  AirNow forecasts by reporting area and issues forecasts once a day, so everyone nearby shares one
  answer for an hour. That keeps the key far below AirNow's hourly limit however many people use
  the app.
- **No logs.** Nothing is written anywhere. The cache holds only the rounded location and
  AirNow's answer, for an hour. The rate limit (60 requests a minute per address) keeps addresses
  in memory for one minute.
- **Narrow.** It answers only this one AirNow request, only for North America, and never passes
  on AirNow's error text, which could repeat the key.

Errors: `400` missing or out-of-area location, `429` too many requests, `502` AirNow answered
with an error, `503` AirNow's limit was reached or the key is missing or refused, `504` AirNow
did not answer. The app then says air quality couldn't be loaded.

`GET /health` returns `{"ok": true}`.

## Deploy on Cloudflare (free)

1. In the Cloudflare dashboard, go to **Workers & Pages** → **Create application** →
   **Import a repository**, and pick `weather-relay`.
2. Keep the project name `weather-relay` (it must match `name` in `wrangler.toml`), leave the
   build settings as they are, and select **Save and Deploy**.
3. Open the Worker → **Settings** → **Variables and Secrets** → **Add**. Choose type **Secret**,
   name it `AIRNOW_API_KEY`, paste the AirNow key as the value, and save (deploy if asked).
4. In **Settings → Observability**, check that **Workers Logs** is off.
5. Check `https://weather-relay.<your-subdomain>.workers.dev/health`, then
   `https://weather-relay.<your-subdomain>.workers.dev/airquality?lat=42.36&lon=-71.06`, which
   should show a list of forecast records.

Every push to `main` deploys again on its own; the secret stays in place.

The free plan allows 100,000 requests a day. The memory cache works on the free `workers.dev`
address. Adding a custom domain under **Settings → Domains & Routes** also turns on Cloudflare's
shared cache, which saves more AirNow requests.

## Tests

`npm test` (Node 20 or newer). The tests stand in for AirNow, so they need no key and no network.

## License

Apache License 2.0. See [LICENSE](LICENSE).
