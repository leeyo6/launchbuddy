// LaunchBuddy feed worker
// Pulls every upcoming orbital/suborbital launch worldwide from Launch Library 2,
// cleans it into a small feed, and keeps the last good copy in KV so the app
// never goes blank. It never invents launch times.
//
// Bindings (wrangler.toml): FEED (KV namespace)
// Optional secret: LL2_API_KEY (thespacedevs.com Patreon key, lifts rate limits)

import { buildFeed, clean, slim } from "../../shared/normalize.js";

// ---------- Test launches (development only) ----------
// Turned on by DEV_FAKES = "1" in wrangler.toml. Clearly flagged isTest so the app labels them.
// "Soon" repeats every 30 min: T-20 min at the start of each half hour, down to T+10 min,
// so you can always test both the countdown and the after-liftoff tracking.
function devLaunches(now = Date.now()) {
  const MIN = 60 * 1000, DAY = 24 * 60 * MIN;
  const soon = Math.floor(now / (30 * MIN)) * 30 * MIN + 20 * MIN;
  const later = Math.floor(now / DAY) * DAY + 2 * DAY + 23 * 60 * MIN + 20 * MIN; // 23:20 UTC ≈ 6:20 PM ET, near sunset
  const raw = (id, name, mission, pad, lat, lon, net, orbit, desc) => ({
    id, name, slug: id, net: new Date(net).toISOString(),
    net_precision: { name: "Minute" },
    window_start: new Date(net).toISOString(), window_end: new Date(net + 2 * 3600 * 1000).toISOString(),
    status: { abbrev: "Go", name: "Go for Launch", description: "TEST LAUNCH, not real. Shown while LaunchBuddy is in development." },
    launch_service_provider: { name: "SpaceX" },
    rocket: { configuration: { name: "Falcon 9", full_name: "Falcon 9 Block 5" } },
    mission: { name: mission, type: "Test", description: desc, orbit },
    pad: {
      id: -1, name: pad, latitude: lat, longitude: lon,
      location: { id: 12, name: "Cape Canaveral SFS, FL, USA", country: { alpha_2_code: "US" }, timezone_name: "America/New_York" },
    },
    probability: 90, webcast_live: false, last_updated: new Date(Math.floor(now / (30 * MIN)) * 30 * MIN).toISOString(),
  });
  return [
    raw("test-soon", "Falcon 9 Block 5 | Starlink Group 10-TEST", "Starlink Group 10-TEST", "Space Launch Complex 40",
      28.56194122, -80.57735736, soon, { name: "Low Earth Orbit", abbrev: "LEO" },
      "Test launch modeled on a typical Starlink flight from SLC-40: northeast up the coast. Not a real launch."),
    raw("test-later", "Falcon 9 Block 5 | Crew-13 (TEST)", "Crew-13 (TEST)", "Launch Complex 39A",
      28.60822681, -80.60428186, later, { name: "Low Earth Orbit", abbrev: "LEO" },
      "Test launch modeled on a crew flight to the space station from LC-39A around sunset. Not a real launch."),
  ].map(l => ({ ...clean(l), isTest: true }));
}

const LL2_PROD = "https://ll.thespacedevs.com/2.3.0";
const LL2_DEV = "https://lldev.thespacedevs.com/2.3.0"; // unthrottled but can lag behind
const LIMIT = 100;  // LL2 max per page
const PAGES = 2;   // 200 launches ≈ 3+ months of dated launches
const KV_KEY = "feed:v2";
const REFRESH_AFTER_MS = 14 * 60 * 1000;  // cron runs every 15 min (2 pages = 8 calls/hour)
const STALE_AFTER_MS = 45 * 60 * 1000;    // flag the feed as stale past this
const INLINE_LOCK_KEY = "feed:lock";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ---------- Fetching ----------
async function fetchLL2(env) {
  const path = `/launches/upcoming/?limit=${LIMIT}&mode=normal&ordering=net`;
  const headers = { Accept: "application/json", "User-Agent": "LaunchBuddy-Feed/2.0" };
  if (env.LL2_API_KEY) headers.Authorization = `Token ${env.LL2_API_KEY}`;

  const errors = [];
  for (const [base, source] of [[LL2_PROD, "ll2"], [LL2_DEV, "ll2-dev"]]) {
    try {
      const results = [];
      for (let page = 0; page < PAGES; page++) {
        const url = `${base}${path}&offset=${page * LIMIT}`;
        let res = await fetch(url, { headers, cf: { cacheTtl: 0 } });
        if ((res.status === 401 || res.status === 403) && headers.Authorization) {
          // A bad or inactive key shouldn't make things worse than having no key.
          errors.push(`${source}: API key rejected (HTTP ${res.status})`);
          delete headers.Authorization;
          res = await fetch(url, { headers, cf: { cacheTtl: 0 } });
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data?.results)) throw new Error("bad body");
        results.push(...data.results);
        if (!data.next) break;
      }
      if (results.length) return { source, results, errors };
      errors.push(`${source}: empty`);
    } catch (e) {
      errors.push(`${source}: ${e.message}`);
    }
  }
  return { source: null, results: null, errors };
}

async function refresh(env) {
  const prev = await readFeed(env);
  const { source, results, errors } = await fetchLL2(env);
  const now = new Date().toISOString();

  if (!results) {
    if (prev) {
      prev.lastError = { at: now, errors };
      await env.FEED.put(KV_KEY, JSON.stringify(prev));
    }
    return prev;
  }

  // The dev mirror lags; never let it overwrite fresher production data.
  if (source === "ll2-dev" && prev?.source === "ll2" &&
      Date.now() - new Date(prev.fetchedAt).getTime() < 6 * 3600 * 1000) {
    prev.lastError = { at: now, errors };
    await env.FEED.put(KV_KEY, JSON.stringify(prev));
    return prev;
  }

  const feed = buildFeed(results, source, { lastError: errors.length ? { at: now, errors } : null });
  await env.FEED.put(KV_KEY, JSON.stringify(feed));
  return feed;
}

async function readFeed(env) {
  const raw = await env.FEED.get(KV_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// ---------- One launch, kept fresh near liftoff ----------
// GET /launch/:id returns { launch: slim, checkedAt, source } (about 0.5 KB) so a phone at a
// viewing spot can poll every minute without downloading the whole feed.
// From 3 hours before liftoff to 30 min after, the worker asks Launch Library 2 for that one
// launch (at most once a minute with an API key, every 8 min without, to stay under the free
// limit) and keeps the answer in Cloudflare's edge cache, not KV, so it costs no KV writes.
const HOT_BEFORE_MS = 3 * 3600 * 1000;
const HOT_AFTER_MS = 30 * 60 * 1000;
const liveCacheKey = id => new Request(`https://launch-feed.internal/live/${encodeURIComponent(id)}`);

async function fetchOne(id, env) {
  const headers = { Accept: "application/json", "User-Agent": "LaunchBuddy-Feed/2.0" };
  if (env.LL2_API_KEY) headers.Authorization = `Token ${env.LL2_API_KEY}`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`${LL2_PROD}/launches/${encodeURIComponent(id)}/?mode=normal`, { headers, signal: ctrl.signal, cf: { cacheTtl: 0 } });
    if (!res.ok) return null;
    const raw = await res.json();
    return raw?.id && raw?.net ? clean(raw) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function launchStatus(id, env, ctx) {
  const headers = { "Cache-Control": "public, max-age=30" };
  if (env.DEV_FAKES === "1" && id.startsWith("test-")) {
    const l = devLaunches().find(x => x.id === id);
    return l ? json({ launch: slim(l), checkedAt: new Date().toISOString(), source: "test" }, 200, headers)
      : json({ error: "not found" }, 404);
  }

  const feed = await readFeed(env);
  const fromFeed = feed?.launches?.find(x => x.id === id) || null;
  let best = fromFeed, checkedAt = feed?.fetchedAt || null, source = "feed";

  const cache = caches.default;
  const hit = await cache.match(liveCacheKey(id));
  let live = hit ? await hit.json().catch(() => null) : null;

  const ref = live?.launch || fromFeed;
  const t = ref ? new Date(ref.net).getTime() : NaN;
  const hot = Number.isFinite(t) && t - Date.now() < HOT_BEFORE_MS && Date.now() - t < HOT_AFTER_MS;
  const freshMs = env.LL2_API_KEY ? 60 * 1000 : 8 * 60 * 1000;

  if (hot && (!live || Date.now() - new Date(live.checkedAt).getTime() > freshMs)) {
    const l = await fetchOne(id, env);
    if (l) {
      live = { launch: l, checkedAt: new Date().toISOString() };
      ctx.waitUntil(cache.put(liveCacheKey(id), new Response(JSON.stringify(live), {
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=21600" },
      })));
    }
  }
  if (live && (!checkedAt || new Date(live.checkedAt) > new Date(checkedAt))) {
    best = live.launch; checkedAt = live.checkedAt; source = "ll2-live";
  }
  if (!best) return json({ error: "not found" }, 404, { "Cache-Control": "no-store" });
  return json({ launch: slim(best), checkedAt, source }, 200, headers);
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);

    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const feed = await readFeed(env);
      return json({
        ok: Boolean(feed),
        source: feed?.source || null,
        fetchedAt: feed?.fetchedAt || null,
        launches: feed?.launches?.length || 0,
        lastError: feed?.lastError || null,
      }, 200, { "Cache-Control": "no-store" });
    }

    const one = url.pathname.match(/^\/launch\/([\w-]{1,64})\/?$/);
    if (one) return launchStatus(one[1], env, ctx);

    let feed = await readFeed(env);
    const age = feed ? Date.now() - new Date(feed.fetchedAt).getTime() : Infinity;

    if (!feed) {
      feed = await refresh(env); // first run ever
    } else if (age > REFRESH_AFTER_MS * 2) {
      // Cron should keep this fresh; if it hasn't, refresh in the background (one at a time).
      const lock = await env.FEED.get(INLINE_LOCK_KEY);
      if (!lock) {
        await env.FEED.put(INLINE_LOCK_KEY, "1", { expirationTtl: 120 });
        ctx.waitUntil(refresh(env));
      }
    }

    if (!feed) return json({ error: "feed unavailable", launches: [] }, 503, { "Cache-Control": "no-store" });

    const ageMs = Date.now() - new Date(feed.fetchedAt).getTime();
    const launches = env.DEV_FAKES === "1" ? [...devLaunches(), ...feed.launches] : feed.launches;
    return json({ ...feed, launches, stale: ageMs > STALE_AFTER_MS, ageSeconds: Math.round(ageMs / 1000) }, 200, {
      "Cache-Control": "public, max-age=60",
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(refresh(env));
  },
};
