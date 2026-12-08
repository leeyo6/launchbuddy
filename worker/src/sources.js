// Where the monitor gets its facts. Every fetch has a timeout and returns null on failure:
// a source being down must never crash the monitor or blank the app.
import { clean } from "../../shared/normalize.js";

const UA = "LaunchBuddy-Monitor/1.0 (+https://leeyo6.github.io/launchbuddy/)";
export const LL2 = env => env.LL2_BASE || "https://ll.thespacedevs.com/2.3.0";
const RLL = env => env.RLL_URL || "https://fdo.rocketlaunch.live/json/launches/next/5";
const NWS = env => env.NWS_BASE || "https://api.weather.gov";

async function getJson(url, { headers = {}, ms = 8000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": UA, ...headers }, signal: ctrl.signal, cf: { cacheTtl: 0 } });
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: await res.json() };
  } catch {
    return { status: 0, data: null };
  } finally {
    clearTimeout(t);
  }
}

// One launch from Launch Library 2, cleaned to our feed shape. Returns { launch, status }.
export async function fetchLL2One(id, env) {
  const url = `${LL2(env)}/launches/${encodeURIComponent(id)}/?mode=normal`;
  const headers = env.LL2_API_KEY ? { Authorization: `Token ${env.LL2_API_KEY}` } : {};
  let r = await getJson(url, { headers });
  if ((r.status === 401 || r.status === 403) && env.LL2_API_KEY) r = await getJson(url); // bad key: try without
  const raw = r.data;
  return { status: r.status, launch: raw?.id && raw?.net ? clean(raw) : null };
}

// RocketLaunch.Live free feed: the next few launches worldwide. Independent second source for times.
export async function fetchRLL(env) {
  const r = await getJson(RLL(env));
  const list = Array.isArray(r.data?.result) ? r.data.result : null;
  if (!list) return null;
  return list.map(x => {
    const t0 = x.t0 || x.win_open || null;
    return {
      id: String(x.id ?? ""),
      name: x.name || "",
      net: t0 && !Number.isNaN(Date.parse(t0)) ? new Date(t0).toISOString() : null,
      sortDate: Number(x.sort_date) ? new Date(Number(x.sort_date) * 1000).toISOString() : null,
      provider: x.provider?.name || "",
      vehicle: x.vehicle?.name || "",
      pad: x.pad?.name || "",
      state: x.pad?.location?.statename || x.pad?.location?.state || "",
      country: x.pad?.location?.country || "",
    };
  });
}

// Find the RocketLaunch.Live entry that is the same launch as ours.
const words = s => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length > 2);
export function matchRLL(l, rll) {
  if (!rll?.length || !l?.net) return null;
  const t = Date.parse(l.net);
  const rocket = words(l.rocket)[0];
  const prov = words(l.provider)[0];
  const mission = new Set(words(l.mission || l.name));
  // Mission numbers ("10-9", "NROL-53" → 53) must agree when both names have them:
  // Starlink launches days apart differ only in their group numbers.
  const nums = x => new Set((String(x || "").match(/\d+(?:-\d+)?/g) || []));
  const ours = nums(l.mission || l.name);
  let best = null, bestScore = 0;
  for (const r of rll) {
    const rt = Date.parse(r.net || r.sortDate || "");
    if (!Number.isFinite(rt) || Math.abs(rt - t) > 36 * 3600000) continue;
    const theirs = nums(r.name);
    if (ours.size && theirs.size && ![...ours].some(n => theirs.has(n))) continue;
    let score = 0;
    if (rocket && words(r.vehicle).includes(rocket)) score += 2;
    if (prov && words(r.provider).includes(prov)) score += 1;
    if (words(r.name).some(w => mission.has(w))) score += 2;
    if (l.location?.country === "US" && /united states|usa|^us$/i.test(r.country)) score += 1;
    score -= Math.abs(rt - t) / 86400000; // closer in time wins ties
    if (score > bestScore) { best = r; bestScore = score; }
  }
  return bestScore >= 3 ? best : null;
}

// National Weather Service hourly forecast at launch time (US pads only).
// The gridpoint lookup is stable, so the caller caches `forecastUrl`.
export async function fetchNWS(lat, lon, netIso, env, forecastUrl = null) {
  let url = forecastUrl;
  if (!url) {
    const p = await getJson(`${NWS(env)}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, { headers: { Accept: "application/geo+json" } });
    url = p.data?.properties?.forecastHourly || null;
    if (!url) return null;
  }
  const f = await getJson(url, { headers: { Accept: "application/geo+json" }, ms: 10000 });
  const periods = f.data?.properties?.periods;
  if (!Array.isArray(periods)) return { forecastUrl: url, wx: null };
  const t = Date.parse(netIso);
  const p = periods.find(x => Date.parse(x.startTime) <= t && t < Date.parse(x.endTime));
  if (!p) return { forecastUrl: url, wx: null };
  const wind = String(p.windSpeed || "").match(/(\d+)(?:\s*to\s*(\d+))?/);
  return {
    forecastUrl: url,
    wx: {
      text: p.shortForecast || "",
      tempF: p.temperatureUnit === "C" ? p.temperature * 9 / 5 + 32 : p.temperature,
      windMph: wind ? Number(wind[2] || wind[1]) : null,
      precipPct: p.probabilityOfPrecipitation?.value ?? null,
      at: p.startTime,
    },
  };
}
