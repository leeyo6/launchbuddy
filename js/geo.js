// Geometry, sun position and visibility helpers.
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

export function distanceKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD, dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
export const kmToMi = km => km * 0.621371;

export function bearing(lat1, lon1, lat2, lon2) {
  const φ1 = lat1 * RAD, φ2 = lat2 * RAD, Δλ = (lon2 - lon1) * RAD;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (Math.atan2(y, x) * DEG + 360) % 360;
}

export function destination(lat, lon, bearingDeg, distKm) {
  const δ = distKm / 6371, θ = bearingDeg * RAD, φ1 = lat * RAD, λ1 = lon * RAD;
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: φ2 * DEG, lon: ((λ2 * DEG + 540) % 360) - 180 };
}

export function wrap180(d) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

const POINTS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
export const compassWord = deg => POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

// Typical medium-lift ascent profile (Falcon 9-like). Good enough for "where to look".
export const ASCENT = [
  { t: 0, downrangeKm: 0, altKm: 0.05 },
  { t: 30, downrangeKm: 2.2, altKm: 5.2 },
  { t: 60, downrangeKm: 10, altKm: 18 },
  { t: 90, downrangeKm: 34, altKm: 42 },
  { t: 150, downrangeKm: 110, altKm: 85 },
];

// Where the rocket appears from an observer: azimuth and elevation above the horizon.
export function skyPosition(obsLat, obsLon, padLat, padLon, flightAz, wp) {
  const pt = flightAz == null ? { lat: padLat, lon: padLon } : destination(padLat, padLon, flightAz, wp.downrangeKm);
  const horizKm = Math.max(0.1, distanceKm(obsLat, obsLon, pt.lat, pt.lon));
  const drop = (horizKm * horizKm) / (2 * 6371);
  const elev = Math.atan2(wp.altKm - drop, horizKm) * DEG;
  return { t: wp.t, az: bearing(obsLat, obsLon, pt.lat, pt.lon), elev, lat: pt.lat, lon: pt.lon };
}

// Sun altitude in degrees (NOAA-style approximation, good to ~0.5°).
export function sunAltitude(date, lat, lon) {
  const d = date.getTime() / 86400000 - 10957.5; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24 + 24) % 24;
  const ha = (gmst * 15 + lon) * RAD - ra;
  return Math.asin(Math.sin(lat * RAD) * Math.sin(dec) + Math.cos(lat * RAD) * Math.cos(dec) * Math.cos(ha)) * DEG;
}

export function lighting(date, lat, lon) {
  const alt = sunAltitude(date, lat, lon);
  if (alt > 0) return { kind: "day", alt, label: "Daytime" };
  if (alt > -3) return { kind: "dusk", alt, label: "Sunrise/sunset" };
  if (alt > -14) return { kind: "twilight", alt, label: "Twilight: a glowing plume is likely" };
  return { kind: "night", alt, label: "Night: a bright streak across the sky" };
}

// How good the view is from a distance, by time of day.
export function visibility(distMi, light) {
  const dark = light && light.kind !== "day";
  if (distMi <= 15) return { score: 5, label: "Excellent", detail: "Close enough to see liftoff and hear the rumble." };
  if (distMi <= 60) return { score: 4, label: "Great", detail: dark ? "A bright streak climbing the sky." : "A clear view of the rocket and its exhaust trail climbing." };
  if (distMi <= 150) return dark
    ? { score: 3, label: "Good", detail: "A bright streak climbing the sky." }
    : { score: 2, label: "Possible", detail: "Small and low on the horizon; look for the exhaust trail." };
  if (distMi <= 400) return dark
    ? { score: 2, label: "Possible", detail: light.kind === "twilight" ? "The twilight plume can be seen hundreds of miles away." : "A faint moving light, low on the horizon." }
    : { score: 1, label: "Unlikely", detail: "Too far away in daylight." };
  if (distMi <= 700 && light?.kind === "twilight") return { score: 1, label: "Long shot", detail: "Only the twilight plume, and only with clear skies." };
  return { score: 0, label: "Not visible", detail: "Too far away to see." };
}
