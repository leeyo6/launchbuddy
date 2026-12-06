// Loads launch data: our worker first, Launch Library 2 directly as a backup,
// and the last copy saved on the phone if both are unreachable.
import { buildFeed } from "../shared/normalize.js";

export const FEED_URL = "https://launch-feed.leeyo6.workers.dev/";
const LL2_DIRECT = "https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=100&mode=normal&ordering=net";
const CACHE_KEY = "lb_feed_v2";

async function getJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function valid(feed) {
  return feed && feed.version === 2 && Array.isArray(feed.launches);
}

export function cachedFeed() {
  try {
    const f = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    return valid(f) ? f : null;
  } catch {
    return null;
  }
}

function save(feed) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(feed)); } catch { /* storage full: fine */ }
}

// Returns { feed, via: "worker" | "direct" | "cache" | null, error }
const DIRECT_MIN_GAP_MS = 10 * 60 * 1000; // stay well under LL2's 15 calls/hour per phone

async function loadDirect(errors) {
  const last = Number(localStorage.getItem("lb_direct_at") || 0);
  if (Date.now() - last < DIRECT_MIN_GAP_MS) {
    const cached = cachedFeed();
    if (cached?.source === "ll2-direct") return cached; // we fetched fresh data recently
  }
  try {
    localStorage.setItem("lb_direct_at", String(Date.now()));
    const raw = await getJson(LL2_DIRECT, 12000);
    if (Array.isArray(raw?.results) && raw.results.length) return buildFeed(raw.results, "ll2-direct");
  } catch (e) {
    errors.push(`direct: ${e.message}`);
  }
  return null;
}

export async function loadFeed() {
  const errors = [];
  let workerFeed = null;
  try {
    const feed = await getJson(FEED_URL, 8000);
    if (valid(feed) && feed.launches.length) workerFeed = feed;
    else errors.push("worker: old or empty feed");
  } catch (e) {
    errors.push(`worker: ${e.message}`);
  }

  // Worker has fresh production data: use it.
  if (workerFeed && workerFeed.source === "ll2" && !workerFeed.stale) {
    save(workerFeed);
    return { feed: workerFeed, via: "worker" };
  }

  // Worker is down, stale, or only has the lagging dev mirror: get fresh data from this phone.
  const direct = await loadDirect(errors);
  if (direct) {
    // Keep the worker's development test launches, if any.
    const tests = (workerFeed?.launches || []).filter(l => l.isTest);
    if (tests.length) direct.launches = [...tests, ...direct.launches.filter(l => !l.isTest)];
    save(direct);
    return { feed: direct, via: "direct" };
  }
  if (workerFeed) {
    save(workerFeed);
    return { feed: workerFeed, via: "worker" };
  }
  const cached = cachedFeed();
  return { feed: cached, via: cached ? "cache" : null, error: errors.join("; ") };
}
