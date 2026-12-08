// Shared by the Cloudflare worker and the app (the app uses it to read
// Launch Library 2 directly if the worker is unreachable).
// Turns raw Launch Library 2 (v2.3.0, mode=normal) launches into the LaunchBuddy feed shape.

// Launch regions people actually travel to. Pads within ~60 km share a region.
export const REGIONS = [
  { key: "space-coast", name: "Space Coast, FL", lat: 28.55, lon: -80.62, tz: "America/New_York" },
  { key: "vandenberg", name: "Vandenberg, CA", lat: 34.70, lon: -120.58, tz: "America/Los_Angeles" },
  { key: "starbase", name: "Starbase, TX", lat: 25.99, lon: -97.16, tz: "America/Chicago" },
  { key: "wallops", name: "Wallops, VA", lat: 37.84, lon: -75.48, tz: "America/New_York" },
  { key: "mahia", name: "Mahia, New Zealand", lat: -39.26, lon: 177.86, tz: "Pacific/Auckland" },
  { key: "kodiak", name: "Kodiak, AK", lat: 57.43, lon: -152.34, tz: "America/Anchorage" },
  { key: "west-texas", name: "West Texas (Blue Origin)", lat: 31.42, lon: -104.76, tz: "America/Chicago" },
  { key: "kourou", name: "Kourou, French Guiana", lat: 5.24, lon: -52.77, tz: "America/Cayenne" },
];

export function distKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function regionFor(lat, lon, location) {
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    const hit = REGIONS.find(r => distKm(lat, lon, r.lat, r.lon) < 60);
    if (hit) return { key: hit.key, name: hit.name, tz: hit.tz };
  }
  const name = location?.name || "Other";
  return {
    key: "loc-" + (location?.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-")),
    name,
    tz: location?.timezone_name || null,
  };
}

// ---------- Flight direction (launch azimuth) ----------
// Estimated from the target orbit's inclination: sin(az) = cos(i) / cos(padLat).
// Which way a rocket goes (NE vs SE, etc.) depends on the site, so each region
// has rules. Always labelled as an estimate with a confidence level.
function azimuthFromInclination(incDeg, padLat, southbound) {
  const c = Math.cos(incDeg * Math.PI / 180) / Math.cos(padLat * Math.PI / 180);
  const base = Math.abs(c) >= 1 ? 90 : Math.asin(c) * 180 / Math.PI; // 0..90 (or negative for retrograde)
  let az = southbound ? 180 - base : base;
  return Math.round(((az % 360) + 360) % 360);
}

export function estimateTrajectory(l, padLat, regionKey) {
  const orbit = (l.mission?.orbit?.abbrev || "").toUpperCase();
  const orbitName = (l.mission?.orbit?.name || "").toLowerCase();
  const text = `${l.name || ""} ${l.mission?.name || ""}`.toLowerCase();
  const rocket = (l.rocket?.configuration?.full_name || l.rocket?.configuration?.name || "").toLowerCase();

  if (rocket.includes("new shepard")) {
    return { azimuthDeg: null, confidence: "high", kind: "vertical", note: "Suborbital, goes nearly straight up" };
  }

  const out = (az, confidence, note) => ({ azimuthDeg: az, confidence, kind: "ascent", note });
  const isISS = /\b(iss|crs|crew-?\d+|dragon|cygnus|starliner|axiom|ax-\d+|ng-\d+|soyuz ms|progress ms|htv)\b/.test(text) || orbit === "ISS";
  const isPolar = orbit === "SSO" || orbit === "PO" || orbitName.includes("polar") || orbitName.includes("sun-synchronous");
  const isGeo = ["GTO", "GEO", "GSO", "SUPER-GTO"].includes(orbit) || orbitName.includes("geo");
  const isDeep = ["TLI", "HELIOCENTRIC", "HELIO-N", "LO", "MARS", "L1", "L2", "SE-L1", "SE-L2", "EL2", "LUNAR"].includes(orbit) ||
    orbitName.includes("lunar") || orbitName.includes("heliocentric") || orbitName.includes("lagrange");
  const isMEO = orbit === "MEO" || /\bgps\b/.test(text);
  const starlink = text.match(/starlink group (\d+)-/);

  if (regionKey === "space-coast") {
    if (isPolar) return out(160, "medium", "Polar: heads south along the coast");
    if (isGeo) return out(95, "medium", "Geostationary transfer: heads east");
    if (isDeep) return out(90, "low", "Deep space: heads roughly east");
    if (isISS) return out(azimuthFromInclination(51.6, padLat, false), "high", "Space station orbit: heads northeast");
    if (starlink) {
      const g = Number(starlink[1]);
      if (g === 6 || g === 8) return out(azimuthFromInclination(43, padLat, true), "high", "Starlink 43°: heads southeast");
      return out(azimuthFromInclination(53, padLat, false), "medium", "Starlink 53°: heads northeast");
    }
    if (isMEO) return out(azimuthFromInclination(55, padLat, false), "medium", "Medium orbit: heads northeast");
    return out(azimuthFromInclination(51.6, padLat, false), "low", "Typical low-orbit path: northeast");
  }

  if (regionKey === "vandenberg") {
    if (starlink) {
      const g = Number(starlink[1]);
      const inc = g === 15 ? 70 : g === 17 ? 97 : g === 11 ? 53 : 70;
      return out(azimuthFromInclination(inc, padLat, true), "medium", `Starlink ${inc}°: heads south`);
    }
    if (isPolar) return out(azimuthFromInclination(97.5, padLat, true), "high", "Polar: heads south over the Pacific");
    return out(azimuthFromInclination(70, padLat, true), "low", "Heads south over the Pacific");
  }

  if (regionKey === "starbase") return out(97, "medium", "Heads east over the Gulf");
  if (regionKey === "wallops") {
    if (isISS) return out(azimuthFromInclination(51.6, padLat, true), "high", "Space station orbit: heads southeast");
    return out(azimuthFromInclination(isPolar ? 97.5 : 51.6, padLat, true), "low", "Heads southeast over the Atlantic");
  }
  if (regionKey === "kourou") {
    if (isPolar) return out(azimuthFromInclination(97.5, padLat, false), "medium", "Polar: heads north");
    return out(90, "medium", "Heads east over the Atlantic");
  }
  if (regionKey === "mahia") {
    if (isPolar) return out(azimuthFromInclination(97.5, padLat, false), "medium", "Polar: heads south");
    return out(90, "low", "Heads out over the Pacific");
  }
  if (isPolar) return out(padLat >= 0 ? 190 : 170, "low", "Polar orbit");
  if (isGeo || isDeep) return out(90, "low", "Heads roughly east");
  return out(90, "low", "Direction unknown, roughly east");
}

// ---------- Normalizing ----------
function num(v) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
}

export function clean(l) {
  const pad = l.pad || {};
  const loc = pad.location || {};
  const lat = num(pad.latitude);
  const lon = num(pad.longitude);
  const region = regionFor(lat, lon, loc);
  const precision = l.net_precision?.name || null; // Second, Minute, Hour, Day, Month, Quarter, Year...
  const status = l.status || {};
  const firm = ["Second", "Minute"].includes(precision) || (!precision && !/T00:00:00Z$/.test(l.net || ""));
  const imageUrl = typeof l.image === "string" ? l.image : (l.image?.image_url || null);
  const thumbUrl = typeof l.image === "string" ? l.image : (l.image?.thumbnail_url || l.image?.image_url || null);
  const vids = [...(l.vid_urls || []), ...(l.mission?.vid_urls || [])]
    .map(v => (typeof v === "string" ? { url: v } : v))
    .filter(v => v && v.url);

  return {
    id: l.id,
    slug: l.slug || null,
    name: l.name || "Launch",
    mission: l.mission?.name || null,
    missionType: l.mission?.type || null,
    description: (l.mission?.description || "").slice(0, 600) || null,
    orbit: l.mission?.orbit?.name || null,
    orbitAbbrev: l.mission?.orbit?.abbrev || null,
    provider: l.launch_service_provider?.name || null,
    rocket: l.rocket?.configuration?.full_name || l.rocket?.configuration?.name || null,
    net: l.net || null,
    netPrecision: precision,
    windowStart: l.window_start || null,
    windowEnd: l.window_end || null,
    firm,
    status: {
      abbrev: status.abbrev || "TBD",
      name: status.name || "To Be Determined",
      description: status.description || null,
    },
    weatherProbability: num(l.probability),
    weatherConcerns: l.weather_concerns || null,
    failReason: l.failreason || null,
    holdReason: l.holdreason || null,
    pad: {
      id: pad.id ?? null,
      name: pad.name || null,
      lat,
      lon,
      mapUrl: pad.map_url || null,
    },
    location: { id: loc.id ?? null, name: loc.name || null, country: loc.country?.alpha_2_code || pad.country?.alpha_2_code || null },
    region,
    trajectory: lat === null ? null : estimateTrajectory(l, lat, region.key),
    imageUrl,
    thumbUrl,
    webcastLive: Boolean(l.webcast_live),
    videos: vids.slice(0, 3).map(v => ({ url: v.url, title: v.title || null })),
    lastUpdated: l.last_updated || null,
  };
}


// Build the feed object from raw LL2 results.
export function buildFeed(results, source, extra = {}) {
  const launches = results.filter(l => l && l.id && l.net).map(clean);
  const regionMap = new Map();
  for (const l of launches) {
    const r = regionMap.get(l.region.key) || { ...l.region, count: 0, lat: l.pad.lat, lon: l.pad.lon };
    r.count += 1;
    regionMap.set(l.region.key, r);
  }
  const now = new Date().toISOString();
  return {
    version: 2,
    source,
    fetchedAt: now,
    updatedAt: now,
    lastError: null,
    regions: [...regionMap.values()].sort((a, b) => b.count - a.count),
    launches,
    ...extra,
  };
}

// The few fields a phone needs to keep a countdown honest (about 0.5 KB).
// Served by the worker at /launch/:id and merged over the full launch by the app.
export function slim(l) {
  return {
    id: l.id,
    net: l.net,
    netPrecision: l.netPrecision,
    firm: l.firm,
    windowStart: l.windowStart,
    windowEnd: l.windowEnd,
    status: { abbrev: l.status?.abbrev || "TBD", name: l.status?.name || null },
    holdReason: l.holdReason || null,
    failReason: l.failReason || null,
    weatherProbability: l.weatherProbability ?? null,
    webcastLive: Boolean(l.webcastLive),
    videos: (l.videos || []).slice(0, 1),
    lastUpdated: l.lastUpdated || null,
  };
}
