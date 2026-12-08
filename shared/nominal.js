// The master "is this launch on track?" indicator. Shared by the worker (authoritative)
// and the app (fallback when offline). Four checks, one word.
//
//   NOMINAL       everything we can check looks good
//   WATCH         something is uncertain (time not confirmed, weather so-so, data getting old)
//   WEATHER RISK  weather likely to stop the launch
//   HOLD / SCRUBBED / LAUNCHED / FAILED   the launch itself says so

const PRECISE = new Set(["Second", "Minute"]);
export const isPrecise = l => PRECISE.has(l?.netPrecision) || (!l?.netPrecision && Boolean(l?.firm));

const RANK = { unknown: 0, ok: 1, warn: 2, bad: 3 };
const worst = checks => checks.reduce((w, c) => (RANK[c.state] > RANK[w] ? c.state : w), "unknown");

// Weather: Space Force / provider "go" odds when published, plus the forecast at launch time.
export function weatherCheck(prob, wx) {
  const parts = [];
  let state = "unknown";
  const bump = s => { if (RANK[s] > RANK[state]) state = s; };
  if (Number.isFinite(prob)) {
    parts.push(`${Math.round(prob)}% go`);
    bump(prob >= 70 ? "ok" : prob >= 40 ? "warn" : "bad");
  }
  if (wx && wx.text) {
    const t = wx.text.toLowerCase();
    const bits = [wx.text];
    if (Number.isFinite(wx.tempF)) bits.push(`${Math.round(wx.tempF)}°F`);
    if (Number.isFinite(wx.windMph)) bits.push(`wind ${Math.round(wx.windMph)} mph`);
    parts.push(bits.join(", "));
    if (/thunder|t-storm|tstorm|lightning/.test(t)) bump("bad");
    else if (/rain|shower|drizzle|fog/.test(t) || wx.windMph >= 25 || wx.precipPct >= 50) bump("warn");
    else bump("ok");
  }
  return { key: "weather", label: "Weather", state, text: parts.join(" · ") || "No forecast yet" };
}

// verify: { agree: true|false|null, pending: bool, scrubbed: bool, sources: [] } from the monitor.
export function computeNominal(l, { checkedAt = null, verify = null, wx = null, now = Date.now() } = {}) {
  const a = l?.status?.abbrev || "TBD";
  const net = new Date(l?.net).getTime();
  const toGo = (net - now) / 1000;

  // Status
  const status = { key: "status", label: "Status" };
  if (a === "Go") Object.assign(status, { state: "ok", text: "Go for launch" });
  else if (a === "In Flight") Object.assign(status, { state: "ok", text: "Liftoff" });
  else if (a === "Success") Object.assign(status, { state: "ok", text: "Launched" });
  else if (a === "Hold") Object.assign(status, { state: "bad", text: l.holdReason ? `Hold: ${l.holdReason}` : "On hold" });
  else if (a === "Failure" || a === "Partial Failure") Object.assign(status, { state: "bad", text: a });
  else if (a === "TBC") Object.assign(status, { state: "warn", text: "Awaiting confirmation" });
  else Object.assign(status, { state: "warn", text: "Not confirmed" });

  // Time
  const time = { key: "time", label: "Time" };
  if (verify?.scrubbed) Object.assign(time, { state: "bad", text: "Scrubbed for this attempt" });
  else if (!isPrecise(l)) Object.assign(time, { state: "warn", text: "Exact time not set" });
  else if (verify?.pending) Object.assign(time, { state: "warn", text: "A change is being verified" });
  else if (verify?.agree === false) Object.assign(time, { state: "warn", text: "Sources disagree on the time" });
  else Object.assign(time, { state: "ok", text: verify?.agree ? "Confirmed by 2 sources" : "Set to the minute" });

  // Weather
  const weather = weatherCheck(l?.weatherProbability, wx);

  // Data freshness: near liftoff we expect a check every couple of minutes.
  const data = { key: "data", label: "Updates" };
  if (!checkedAt) Object.assign(data, { state: "unknown", text: "Not checked yet" });
  else {
    const ageMin = (now - new Date(checkedAt).getTime()) / 60000;
    const limit = toGo < 3600 && toGo > -1800 ? 10 : 45;
    const ago = ageMin < 1 ? "just now" : ageMin < 90 ? `${Math.round(ageMin)} min ago` : `${Math.round(ageMin / 60)} h ago`;
    Object.assign(data, { state: ageMin <= limit ? "ok" : "warn", text: `Checked ${ago}` });
  }

  const checks = [status, time, weather, data];
  let level, word;
  if (a === "Success") { level = "done"; word = "LAUNCHED"; }
  else if (a === "Failure" || a === "Partial Failure") { level = "bad"; word = "FAILED"; }
  else if (a === "In Flight") { level = "ok"; word = "LIFTOFF"; }
  else if (verify?.scrubbed) { level = "bad"; word = "SCRUBBED"; }
  else if (a === "Hold") { level = "bad"; word = "HOLD"; }
  else {
    const w = worst(checks);
    if (w === "bad") { level = "bad"; word = weather.state === "bad" ? "WEATHER RISK" : "NO-GO RISK"; }
    else if (w === "warn") { level = "warn"; word = "WATCH"; }
    else { level = "ok"; word = "NOMINAL"; }
  }
  const lead = checks.find(c => c.state === (level === "ok" ? "none" : level === "warn" ? "warn" : "bad"));
  return { level, word, line: lead ? lead.text : level === "done" ? "Successful launch" : "On track", checks };
}
