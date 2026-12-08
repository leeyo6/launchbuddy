// LaunchBuddy feed worker
// Pulls every upcoming orbital/suborbital launch worldwide from Launch Library 2,
// cleans it into a small feed, and keeps the last good copy in KV so the app
// never goes blank. It never invents launch times.
//
// Bindings (wrangler.toml): FEED (KV namespace)
// Optional secret: LL2_API_KEY (thespacedevs.com Patreon key, lifts rate limits)

import { buildFeed, clean, slim } from "../../shared/normalize.js";
import { computeNominal } from "../../shared/nominal.js";
import { Monitor } from "./monitor.js";
import { payEnabled, payConfig, checkout, claim, webhook, restore, redeem, passFromToken } from "./pay.js";
import { pushConfigured } from "./webpush.js";

export { Monitor };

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
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ---------- Fetching ----------
async function fetchLL2(env) {
  const path = `/launches/upcoming/?limit=${LIMIT}&mode=normal&ordering=net`;
  const headers = { Accept: "application/json", "User-Agent": "LaunchBuddy-Feed/2.0" };
  if (env.LL2_API_KEY) headers.Authorization = `Token ${env.LL2_API_KEY}`;

  const errors = [];
  for (const [base, source] of [[env.LL2_BASE || LL2_PROD, "ll2"], [env.LL2_DEV_BASE || LL2_DEV, "ll2-dev"]]) {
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

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

const monitorOf = env => env.MONITOR.get(env.MONITOR.idFromName("main"));

async function readBody(request, max = 16 * 1024) {
  const text = await request.text();
  if (text.length > max) throw new Error("too large");
  return text;
}
const jsonBody = async request => { try { return JSON.parse(await readBody(request)); } catch { return null; } };

function feedLaunch(feed, id, env) {
  if (env.DEV_FAKES === "1" && id.startsWith("test-")) return devLaunches().find(x => x.id === id) || null;
  return feed?.launches?.find(x => x.id === id) || null;
}

// Live status for one launch (~1 KB): time, status, weather, verification and the master indicator.
async function launchStatus(id, env) {
  const feed = await readFeed(env);
  const fromFeed = feedLaunch(feed, id, env);
  let got = null;
  try { got = await monitorOf(env).getLaunch(id, fromFeed); } catch { /* monitor down: fall back to the feed */ }
  const launch = got?.launch || fromFeed;
  if (!launch) return json({ error: "not found" }, 404, { "Cache-Control": "no-store" });
  const checkedAt = got?.checkedAt || feed?.fetchedAt || null;
  const verify = got?.verify || null;
  const wx = got?.wx || null;
  return json({
    launch: slim(launch),
    checkedAt,
    verify,
    wx,
    nominal: computeNominal(launch, { checkedAt, verify, wx }),
    events: (got?.events || []).map(e => ({ at: new Date(e.at).toISOString(), kind: e.kind, text: e.text })),
    source: got ? "monitor" : "feed",
  }, 200, { "Cache-Control": "public, max-age=20" });
}

async function api(request, env, url) {
  const p = url.pathname;
  const monitor = monitorOf(env);

  if (p === "/monitor") return json(await monitor.status(), 200, { "Cache-Control": "no-store" });

  // ---- push alerts
  if (p === "/push/config") return json({ enabled: pushConfigured(env), publicKey: env.VAPID_PUBLIC || null, needsPass: payEnabled(env) });
  if (p === "/push/subscribe" && request.method === "POST") {
    const b = await jsonBody(request);
    if (!pushConfigured(env)) return json({ ok: false, error: "Alerts aren't set up yet" }, 503);
    if (payEnabled(env) && !(await passFromToken(b?.pass, env, monitor))) return json({ ok: false, error: "pass required" }, 402);
    const launch = feedLaunch(await readFeed(env), String(b?.launchId || ""), env);
    if (!launch) return json({ ok: false, error: "unknown launch" }, 404);
    const r = await monitor.subscribe(launch, b.subscription, typeof b.tz === "string" ? b.tz.slice(0, 64) : null);
    if (r.ok && b.test) await monitor.testPush(b.subscription);
    return json(r, r.ok ? 200 : 400);
  }
  if (p === "/push/unsubscribe" && request.method === "POST") {
    const b = await jsonBody(request);
    return json(await monitor.unsubscribe(String(b?.endpoint || ""), String(b?.launchId || "")));
  }
  if (p === "/push/list" && request.method === "POST") {
    const b = await jsonBody(request);
    return json({ launchIds: await monitor.subscribed(String(b?.endpoint || "")) });
  }

  // ---- Launch Pass
  if (p === "/pay/config") return json(payConfig(env));
  if (!payEnabled(env)) return json({ ok: false, error: "payments not set up" }, 503);
  if (p === "/pay/checkout" && request.method === "POST") return json(await checkout(await jsonBody(request), env));
  if (p === "/pay/claim") return json(await claim(url.searchParams.get("session"), env, monitor), 200, { "Cache-Control": "no-store" });
  if (p === "/pay/webhook" && request.method === "POST") {
    const r = await webhook(await readBody(request, 256 * 1024), request.headers.get("Stripe-Signature"), env, monitor);
    return json(r.body, r.status);
  }
  if (p === "/pay/restore" && request.method === "POST") return json(await restore(await jsonBody(request), env, monitor));
  if (p === "/pay/redeem" && request.method === "POST") return json(await redeem((await jsonBody(request))?.token, env, monitor));
  if (p === "/pay/verify" && request.method === "POST") {
    const pass = await passFromToken((await jsonBody(request))?.token, env, monitor);
    return json({ valid: Boolean(pass) }, 200, { "Cache-Control": "no-store" });
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const feed = await readFeed(env);
      return json({
        ok: Boolean(feed),
        source: feed?.source || null,
        fetchedAt: feed?.fetchedAt || null,
        launches: feed?.launches?.length || 0,
        lastError: feed?.lastError || null,
        push: pushConfigured(env),
        payments: payEnabled(env),
      }, 200, { "Cache-Control": "no-store" });
    }

    const one = url.pathname.match(/^\/launch\/([\w-]{1,64})\/?$/);
    if (one) return launchStatus(one[1], env);

    if (url.pathname !== "/") {
      try {
        const r = await api(request, env, url);
        if (r) return r;
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 500, { "Cache-Control": "no-store" });
      }
      return json({ error: "not found" }, 404);
    }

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

  // Every 15 min: refresh the full feed, and make sure the monitor's 1-minute loop is running.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refresh(env));
    ctx.waitUntil(monitorOf(env).kick().catch(() => {}));
  },
};
