# LaunchBuddy

Rocket launches near you: see what's launching, how far away it is, where to watch, and point your phone at the sky.

**Live app:** https://leeyo6.github.io/launchbuddy/ (installable: Share → Add to Home Screen on iPhone, Install on Android)

## What it does

- **Launch list:** every upcoming launch worldwide, grouped Today / Tomorrow / Next 7 days / Later, with miles from you and a live countdown. Filter by date, distance and launch site.
- **Launch detail:** confirmed or estimated time (worded honestly for how precise it is), the launch window, your distance, which way to look, visibility, when the sound arrives, weather (Space Force launch odds plus the National Weather Service forecast at launch time), hand-picked viewing spots with directions, a map with the expected flight path, add to calendar, and share.
- **Viewfinder:** a marker pinned to the pad, then to the rocket after liftoff, over the camera or (camera off) a drawn horizon with compass points, plus the expected flight path. Live countdown that follows delays, holds and scrubs ("Delayed 12 min, new time 6:42 PM"), when the rocket should clear your horizon, when the sound arrives, and a link out to the official stream. It keeps the screen awake and records video with sound that you can save or share.

## How data flows

```
Launch Library 2  ──(every 15 min)──▶  Cloudflare worker (launch-feed)  ──▶  app
  (thespacedevs.com)                    keeps last good copy in KV
        └─────────────── backup: app reads LL2 directly if the worker is down ──┘
                                       last resort: copy saved on the phone
```

The worker never invents launch times. If Launch Library 2 is down it keeps serving the last good copy and marks it `stale`.

## Files

| Path | What |
|---|---|
| `index.html`, `css/`, `js/` | The app (plain JS modules, no build step) |
| `shared/normalize.js` | Turns Launch Library 2 data into our feed. Used by the worker **and** the app's backup path |
| `data/spots.json` | Viewing spots and quick-pick cities. **Edit this to add spots**; no code changes needed |
| `worker/` | Cloudflare worker that serves the feed |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app and offline support |

Updates: push to `main` and GitHub Pages redeploys in about a minute. The app loads its files network-first, so phones pick up changes the next time it opens.

## Worker setup (one time)

```powershell
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create FEED     # paste the printed id into wrangler.toml
npx wrangler deploy
```

Check it: `https://launch-feed.leeyo6.workers.dev/health`

Optional: a Launch Library 2 API key (from thespacedevs.com Patreon) lifts the 15 calls/hour free limit, which Cloudflare's shared IPs can hit:

```powershell
npx wrangler secret put LL2_API_KEY
```

## Feed format (v2)

`GET https://launch-feed.leeyo6.workers.dev/` returns `{ version: 2, source, fetchedAt, stale, regions[], launches[] }`. Each launch has `id, name, mission, rocket, provider, net, netPrecision, windowStart, windowEnd, firm, status{abbrev,name,description}, weatherProbability, pad{name,lat,lon}, location{name,country}, region{key,name,tz}, trajectory{azimuthDeg,confidence,note}, imageUrl, thumbUrl, videos[]`.

`GET https://launch-feed.leeyo6.workers.dev/launch/:id` returns just one launch's time and status (about 0.5 KB): `{ launch: { id, net, netPrecision, firm, windowStart, windowEnd, status, holdReason, failReason, weatherProbability, webcastLive, videos }, checkedAt, source }`. From 3 hours before liftoff to 30 min after, the worker re-checks Launch Library 2 for that launch (every minute with an API key, every 8 min without) and keeps the answer in Cloudflare's edge cache. The app polls this for the launch that's open and in the viewfinder (every 45 s in the last hour), so the countdown, delays, holds and scrubs stay current without downloading the whole feed again. The full feed is only re-fetched every 15 min.

`trajectory.azimuthDeg` is **estimated** from the target orbit and launch site (see `estimateTrajectory` in `shared/normalize.js`), with `confidence` high, medium or low.

## Before scaling up

- Map tiles come from OpenStreetMap's free tile server, which is fine for light use. Switch to a paid provider (MapTiler, Stadia, Mapbox) before heavy traffic: one line in `js/app.js`.
- Get a Launch Library 2 API key (see above).
- Viewing spot details (fees, closures) change. Review `data/spots.json` periodically.
