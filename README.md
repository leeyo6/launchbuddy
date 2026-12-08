# LaunchBuddy

Rocket launches near you: see what's launching, how far away it is, where to watch, and point your phone at the sky.

**Live app:** https://leeyo6.github.io/launchbuddy/ (installable: Share → Add to Home Screen on iPhone, Install on Android)

## What it does

- **Opens on what matters.** If there's a launch in the next 3 hours that you could actually see, it's at the top ("tonight" mode). Otherwise the list offers **Planning a trip?** with arrival and departure dates. US launches only; other countries sit behind one link at the bottom.
- **One status word:** NOMINAL, WATCH, WEATHER RISK, HOLD, SCRUBBED or LAUNCHED, built from four checks: status, time (confirmed by 2 sources?), weather at launch time, and how fresh the data is. Tap it for the details and recent changes.
- **Map with the viewing range:** 15 mi ring (see liftoff), 60 mi (clear view), maximum distance for day or night, the flight-direction cone, and whether you're in range.
- **Viewfinder:** marker on the pad, then on the rocket, over the camera or a drawn horizon and compass. Live estimated altitude, speed and range while you watch or film. Clean video recording.
- **Alerts** (push) when a launch is delayed, moved earlier, held, scrubbed or back on, plus 30 and 5 minutes before liftoff. iPhone: guided through Add to Home Screen first.
- **Launch Pass** (one-time, no account): alerts, flight path and telemetry, every viewing spot. Restore on any phone, years later, with the receipt email.

## How data flows

```
Launch Library 2 ──(15 min)──▶ worker feed (KV) ──▶ app list
        │
        └──(every 1–30 min, closer = more often)──▶ Monitor agent ──▶ /launch/:id  (~1 KB per check)
RocketLaunch.Live (2nd source) ─┘    │  verifies every change,       ──▶ push alerts
NWS forecast at launch time ────────┘  logs every decision          ──▶ /monitor  (status page)
```

**How a delay gets verified before anyone hears about it:** Launch Library 2 reports a new time or status → the Monitor holds it as "pending" (the app shows WATCH, "a change is being verified") → it re-reads a minute later. It's confirmed when it reads the same twice, or RocketLaunch.Live independently agrees, or (only if rate-limited) it has stood for 10 minutes. Older copies of the data are ignored, so a stale cache can't undo a delay. Then the change is logged, shown in the app, and each subscriber gets one alert (retried for 30 min if their phone was unreachable).

**Status page:** `status.html` (e.g. https://leeyo6.github.io/launchbuddy/status.html) shows whether the agent loop is running, what it's watching, verification state, alert counts, and its recent decisions.

## Files

| Path | What |
|---|---|
| `index.html`, `css/`, `js/` | The app (plain JS modules, no build step) |
| `shared/normalize.js` | Turns Launch Library 2 data into our feed. Used by the worker **and** the app's backup path |
| `shared/nominal.js` | The NOMINAL / WATCH / HOLD indicator, shared by worker and app |
| `js/live.js`, `js/pass.js`, `js/alerts.js` | Live status polling, Launch Pass, push alerts |
| `worker/src/monitor.js` | The Monitor agent (Durable Object, 1-minute loop) |
| `worker/src/webpush.js`, `worker/src/pay.js`, `worker/src/sources.js` | Push encryption, Stripe and restore, data sources |
| `status.html` | Monitor status page |
| `data/spots.json` | Viewing spots and quick-pick cities. **Edit this to add spots**; no code changes needed |
| `worker/` | Cloudflare worker that serves the feed |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app and offline support |

Updates: push to `main` and GitHub Pages redeploys in about a minute. The app loads its files network-first, so phones pick up changes the next time it opens.

## Worker setup

Everything works with no secrets: alerts are off and the Launch Pass is off (everything free). Each secret turns one thing on.

```powershell
cd worker
npm install
npx wrangler login
npx wrangler deploy                      # also creates the Monitor agent (Durable Object)
```

Check it: `https://launch-feed.leeyo6.workers.dev/health` and the status page.

**1. Faster checks near liftoff (strongly recommended).** Without a key the Monitor can only make about 5 checks an hour, so a delay can take 10+ minutes to confirm. With a Launch Library 2 key (thespacedevs.com Patreon) it checks every minute in the last hour.

```powershell
npx wrangler secret put LL2_API_KEY
```

**2. Push alerts.**

```powershell
node scripts/vapid-keys.mjs              # prints two keys
npx wrangler secret put VAPID_PUBLIC     # paste the first
npx wrangler secret put VAPID_PRIVATE    # paste the second
npx wrangler secret put VAPID_SUBJECT    # mailto:you@yourdomain.com (Apple requires a contact)
```

**3. Launch Pass (Stripe).** In the Stripe dashboard: create a product "Launch Pass" with a one-time price ($4.99) and copy its price ID (`price_...`). Turn on Apple Pay and Google Pay under Payment methods. Add a webhook endpoint `https://launch-feed.leeyo6.workers.dev/pay/webhook` for `checkout.session.completed` and copy its signing secret.

```powershell
npx wrangler secret put STRIPE_SECRET          # sk_live_... (sk_test_... while testing)
npx wrangler secret put STRIPE_PRICE_ID        # price_...
npx wrangler secret put STRIPE_WEBHOOK_SECRET  # whsec_...
npx wrangler secret put PASS_SECRET            # any long random string; never change it (it signs every pass)
```

Random string in PowerShell: `-join ((1..48) | ForEach-Object { [char](Get-Random -Min 97 -Max 123) })`

**4. Restore by email (Resend, free tier).** Verify a sending domain at resend.com, then:

```powershell
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put MAIL_FROM              # e.g. LaunchBuddy <pass@yourdomain.com>
```

Before real users: set `DEV_FAKES = "0"` in `wrangler.toml` (removes the TEST launches) and deploy again.

## Feed format (v2)

`GET https://launch-feed.leeyo6.workers.dev/` returns `{ version: 2, source, fetchedAt, stale, regions[], launches[] }`. Each launch has `id, name, mission, rocket, provider, net, netPrecision, windowStart, windowEnd, firm, status{abbrev,name,description}, weatherProbability, pad{name,lat,lon}, location{name,country}, region{key,name,tz}, trajectory{azimuthDeg,confidence,note}, imageUrl, thumbUrl, videos[]`.

`GET /launch/:id` returns one launch as the Monitor sees it (about 1 KB): `{ launch: {id, net, netPrecision, firm, windowStart, windowEnd, status, holdReason, failReason, weatherProbability, webcastLive, videos}, checkedAt, verify: {agree, pending, scrubbed, sources}, wx: {text, tempF, windMph, precipPct}, nominal: {level, word, line, checks[]}, events[], source }`. The app polls it for the open launch and the viewfinder (every 45 s in the last hour). The full feed is only re-fetched every 15 min.

Other endpoints: `/monitor` (status), `/push/config|subscribe|unsubscribe|list`, `/pay/config|checkout|claim|webhook|restore|redeem|verify`.

`trajectory.azimuthDeg` is **estimated** from the target orbit and launch site (see `estimateTrajectory` in `shared/normalize.js`), with `confidence` high, medium or low.

## Before scaling up

- Map tiles come from OpenStreetMap's free tile server, which is fine for light use. Switch to a paid provider (MapTiler, Stadia, Mapbox) before heavy traffic: one line in `js/app.js`.
- Get a Launch Library 2 API key (see above).
- Viewing spot details (fees, closures) change. Review `data/spots.json` periodically.
