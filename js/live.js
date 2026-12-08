// Live status for one launch: small polls (about 0.5 KB each) so the countdown stays honest
// at the viewing spot, plus plain-English wording for delays, holds and scrubs.
import { FEED_URL } from "./feed.js";

const PRECISE = new Set(["Second", "Minute"]);
const isPrecise = l => PRECISE.has(l.netPrecision) || (!l.netPrecision && l.firm);

// ---------- what the user first saw ("baseline"), so we can say "Delayed 12 min"
const BASE_KEY = "lb_seen_net";
function readBases() { try { return JSON.parse(localStorage.getItem(BASE_KEY) || "{}"); } catch { return {}; } }
function writeBases(b) {
  const keep = Object.entries(b).sort((x, y) => y[1].at - x[1].at).slice(0, 40); // only recent ones
  try { localStorage.setItem(BASE_KEY, JSON.stringify(Object.fromEntries(keep))); } catch { /* full */ }
}

// Remember the time a person planned around. Reset once that time is long gone,
// so after a scrub the next attempt becomes the new plan.
export function remember(l) {
  if (!l?.id || !l.net) return;
  const b = readBases();
  const cur = b[l.id];
  const stale = cur && Date.now() > new Date(cur.net).getTime() + 6 * 3600 * 1000;
  if (!cur || stale || (!cur.precise && isPrecise(l))) {
    b[l.id] = { net: l.net, precise: isPrecise(l), at: Date.now() };
    writeBases(b);
  }
}
const baseOf = l => readBases()[l.id] || null;

const hm = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function span(min) {
  const a = Math.abs(min);
  if (a < 60) return `${a} min`;
  const h = Math.floor(a / 60), m = a % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// { tone: go | wait | hold | done | bad, label, detail, shiftMin, key }
// key changes whenever the news changes, so the viewer can buzz once per change.
export function liveStatus(l) {
  const a = l.status?.abbrev || "TBD";
  const base = baseOf(l);
  const precise = isPrecise(l);
  const shiftMin = base?.precise && precise ? Math.round((new Date(l.net) - new Date(base.net)) / 60000) : 0;
  const out = (tone, label, detail) => ({ tone, label, detail, shiftMin, key: `${a}|${l.net}|${label}` });

  if (a === "Success") return out("done", "Launched", "Successful launch.");
  if (a === "Failure" || a === "Partial Failure") return out("bad", a === "Failure" ? "Launch failed" : "Partial failure", l.failReason || "");
  if (a === "In Flight") return out("go", "Liftoff!", "The rocket is on its way.");
  if (a === "Hold") return out("hold", "Hold", l.holdReason || "The countdown is paused. Stay where you are: it often resumes.");

  // Scrubbed: a set time became vague, or moved by half a day or more.
  if (base?.precise && (!precise || Math.abs(shiftMin) >= 12 * 60)) {
    const d = new Date(l.net);
    return out("hold", "Scrubbed", precise
      ? `Not today. Next try ${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} at ${hm(l.net)}.`
      : "Not today. The next date isn't set yet.");
  }
  if (shiftMin >= 1) return out("wait", `Delayed ${span(shiftMin)}`, `New time ${hm(l.net)} (was ${hm(base.net)}).`);
  if (shiftMin <= -1) return out("hold", `Moved ${span(shiftMin)} earlier`, `New time ${hm(l.net)} (was ${hm(base.net)}).`);
  if (a === "Go") return out("go", "Go for launch", "On schedule.");
  if (a === "TBC") return out("wait", "Awaiting confirmation", "The time may still change.");
  return out("wait", "Not confirmed", "The date or time may still change.");
}

// "Updated 2 min ago" so people know how fresh the countdown is.
export function freshness(checkedAt, ok) {
  if (!checkedAt) return ok === false ? "Can't reach launch updates" : "";
  const m = Math.round((Date.now() - new Date(checkedAt).getTime()) / 60000);
  const age = m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
  return ok === false ? `Offline · last update ${age}` : `Updated ${age}`;
}

// Poll one launch. Every 45 s near liftoff, every 5 min within 6 h, every 15 min otherwise.
// Paused while the app is in the background; checks right away when it comes back.
export function watchLaunch(l, onData) {
  let net = l.net, timer = 0, lastPoll = 0, stopped = false;

  function gap() {
    const sec = (new Date(net).getTime() - Date.now()) / 1000;
    if (sec < 3600 && sec > -1800) return 45000;
    if (sec < 6 * 3600) return 5 * 60000;
    return 15 * 60000;
  }
  async function poll() {
    clearTimeout(timer);
    if (stopped) return;
    if (document.hidden) { timer = setTimeout(poll, gap()); return; }
    lastPoll = Date.now();
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      const res = await fetch(`${FEED_URL}launch/${encodeURIComponent(l.id)}`, { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(t);
      if (!res.ok) throw new Error(res.status);
      const body = await res.json();
      if (!stopped && body?.launch?.id === l.id) {
        net = body.launch.net || net;
        onData({ ok: true, launch: body.launch, checkedAt: body.checkedAt, nominal: body.nominal || null, verify: body.verify || null, wx: body.wx || null, events: body.events || [] });
      }
    } catch {
      if (!stopped) onData({ ok: false });
    }
    if (!stopped) timer = setTimeout(poll, gap());
  }
  const onVis = () => { if (!document.hidden && Date.now() - lastPoll > 30000) poll(); };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("online", onVis);
  poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("online", onVis);
  };
}
