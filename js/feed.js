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
export async function loadFeed() {
  const errors = [];
  try {
    const feed = await getJson(FEED_URL, 8000);
    if (valid(feed) && feed.launches.length) {
      save(feed);
      return { feed, via: "worker" };
    }
    errors.push("worker: old or empty feed");
  } catch (e) {
    errors.push(`worker: ${e.message}`);
  }

  try {
    const raw = await getJson(LL2_DIRECT, 12000);
    if (Array.isArray(raw?.results) && raw.results.length) {
      const feed = buildFeed(raw.results, "ll2-direct");
      save(feed);
      return { feed, via: "direct" };
    }
  } catch (e) {
    errors.push(`direct: ${e.message}`);
  }

  const cached = cachedFeed();
  return { feed: cached, via: cached ? "cache" : null, error: errors.join("; ") };
}
