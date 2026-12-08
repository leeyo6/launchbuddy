import { loadFeed, cachedFeed } from "./feed.js";
import { distanceKm, kmToMi, bearing, compassWord, destination, lighting } from "./geo.js";
import { mountViewer } from "./viewer.js";
import { watchLaunch, liveStatus, remember } from "./live.js";
import { computeNominal } from "../shared/nominal.js";
import { hasPass, payConfig, refreshPass, handleReturn, startCheckout, requestRestore, passEmail } from "./pass.js";
import { pushMode, alertsOn, enableAlerts, disableAlerts, iosBrowser, iosTooOld } from "./alerts.js";

// ---------------------------------------------------------------- state
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const state = {
  feed: cachedFeed(),
  via: null,
  loading: true,
  lastSync: 0,
  spots: [],
  cities: [],
  loc: LS.get("lb_loc", null),            // { lat, lon, label, mode: "gps" | "city" }
  scope: LS.get("lb_scope", "us") === "world" ? "world" : "us", // other countries only when asked
  trip: LS.get("lb_trip", null),          // { from: "2026-12-12", to: "2026-12-18" } when planning a visit
  open: null,                              // id of the expanded launch
  userClosed: false,                       // user collapsed everything on purpose
  picked: false,                           // user chose a row (otherwise we keep the top one open)
};
let teardown = null, tickTimer = null, map = null;
let openWatch = null, openWatchId = null;   // small live polls for the launch that's open

const app = document.getElementById("app");
const sheetRoot = document.getElementById("sheet-root");

// ---------------------------------------------------------------- icons (stroke icons, Feather-style, MIT)
const svg = (d, extra = "") => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`;
const ICON = {
  share: svg('<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/>'),
  bell: svg('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>'),
  scope: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/>'),
  go: svg('<path d="M3 11 22 2l-9 19-2-8-8-2z"/>', 'fill="currentColor"'),
  prev: svg('<path d="m15 18-6-6 6-6"/>'),
  next: svg('<path d="m9 18 6-6-6-6"/>'),
};

// ---------------------------------------------------------------- helpers
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const netMs = l => new Date(l.net).getTime();
const TIME_PRECISE = new Set(["Second", "Minute"]);
const TIME_APPROX = new Set(["Hour", "Morning (local)", "Afternoon (local)"]);
const hasTime = l => TIME_PRECISE.has(l.netPrecision) || (!l.netPrecision && l.firm);
const hasDay = l => hasTime(l) || TIME_APPROX.has(l.netPrecision) || l.netPrecision === "Day";
const done = l => ["Success", "Failure", "Partial Failure"].includes(l.status.abbrev);

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2400);
}

function title(l) {
  const m = l.mission || l.name.split("|").pop().trim();
  return m.replace(/\s*\(TEST\)$/i, "").replace(/-TEST$/i, "");
}
function padShort(name = "") {
  return name
    .replace(/^Space Launch Complex /i, "SLC-")
    .replace(/^Launch Complex /i, "LC-")
    .replace(/^Launch Area /i, "LA-")
    .replace(/^Rocket Lab Launch Complex /i, "RL LC-")
    .replace(/^Orbital Launch Mount[^,]*/i, "Starbase OLM")
    .replace(/^Launch Pad /i, "Pad ");
}
const siteShort = (l) => (l.region?.name || "").replace(/, (FL|CA|TX|VA|AK)$/, "").replace(/, People's Republic of China$/, ", China");
const fmtMi = mi => (mi == null ? "–" : mi < 10 ? mi.toFixed(1) : Math.round(mi).toLocaleString());
const distMi = l => (state.loc && l.pad.lat != null ? kmToMi(distanceKm(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon)) : null);

function clockParts(sec) {
  const a = Math.abs(Math.round(sec));
  return { d: Math.floor(a / 86400), h: Math.floor((a % 86400) / 3600), m: Math.floor((a % 3600) / 60), s: a % 60 };
}
const p2 = n => String(n).padStart(2, "0");

// Left column of a row: the one thing that matters at a glance.
function whenCell(l, now = Date.now()) {
  const sec = (netMs(l) - now) / 1000;
  const d = new Date(l.net);
  const { d: D, h, m, s } = clockParts(sec);
  if (done(l)) return { big: "Done", small: `${h ? h + "h " : ""}${m}m ago`, live: false };
  if (!hasTime(l)) {
    return { big: d.toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" }), small: TIME_APPROX.has(l.netPrecision) ? "time approx." : "time TBD", live: false };
  }
  if (sec < 0 && sec > -3600) return { big: `T+${m}:${p2(s)}`, small: "in flight", live: true };
  if (sec <= 3600) return { big: `${m}:${p2(s)}`, small: "T-minus", live: true };
  if (D === 0) return { big: `${h}h ${p2(m)}m`, small: d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }), live: false };
  const day = D === 1 ? "Tomorrow" : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return { big: D === 1 ? "Tmrw" : d.toLocaleDateString([], { month: "short", day: "numeric" }), small: `${D === 1 ? "" : d.toLocaleDateString([], { weekday: "short" }) + " "}${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`, live: false, day };
}

function bigClock(l, now = Date.now()) {
  if (!hasTime(l)) return null;
  const sec = (netMs(l) - now) / 1000;
  const { d, h, m, s } = clockParts(sec);
  return `T${sec > 0 ? "−" : "+"}${d ? d + "d " : ""}${d || h ? p2(h) + ":" : ""}${p2(m)}:${p2(s)}`;
}

function whenLine(l) {
  const d = new Date(l.net);
  if (hasTime(l)) {
    const today = new Date().toDateString() === d.toDateString();
    const tmrw = new Date(Date.now() + 86400000).toDateString() === d.toDateString();
    const day = today ? "Today" : tmrw ? "Tomorrow" : d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
    const ws = l.windowStart && l.windowEnd && l.windowEnd !== l.windowStart
      ? ` · window until ${new Date(l.windowEnd).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
    return `${day} at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}${ws}`;
  }
  if (l.netPrecision === "Day") return `${d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })} · time not set yet`;
  return `${d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })} · approximate time`;
}

// ---------------------------------------------------------------- data
async function sync() {
  if (state.syncing) return;
  state.syncing = true;
  state.lastSync = Date.now();
  const r = await loadFeed();
  state.syncing = false;
  const first = state.loading;
  state.loading = false;
  state.via = r.via;
  if (r.feed) state.feed = r.feed;
  if (route().name === "view") return;
  if (first) renderShell();
  else renderList({ keepMap: true });
}

async function loadSpots() {
  try {
    const data = await (await fetch("data/spots.json", { cache: "no-cache" })).json();
    state.spots = data.spots || [];
    state.cities = data.cities || [];
  } catch { /* optional */ }
}

// How far away this launch can be seen, by time of day at the pad (matches geo.visibility()).
function viewRange(l) {
  const light = lighting(new Date(l.net), l.pad.lat, l.pad.lon);
  const maxMi = light.kind === "day" ? 150 : light.kind === "twilight" ? 700 : light.kind === "dusk" ? 250 : 400;
  return { liftoffMi: 15, clearMi: 60, maxMi, light };
}

// "Tonight" mode: a launch in the next 3 hours (or just launched) that you could actually see.
function isTonight(l, now = Date.now()) {
  const toGo = netMs(l) - now;
  if (!hasTime(l) || done(l) || toGo > 3 * 3600000 || toGo < -30 * 60000) return false;
  const mi = distMi(l);
  return mi == null ? l.location.country === "US" : mi <= viewRange(l).maxMi;
}

const dayStart = s => new Date(`${s}T00:00:00`).getTime();
const tripLabel = t => {
  const f = d => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
  return t.from === t.to ? f(t.from) : `${f(t.from)} – ${f(t.to)}`;
};

// Which launches to show, in order: a launch you can catch tonight first, then US launches by
// distance and time. Other countries only when the user asks for them.
function visibleLaunches() {
  const now = Date.now();
  const all = (state.feed?.launches || []).filter(l => {
    if (!hasDay(l) || l.pad.lat == null) return false;
    const t = netMs(l);
    if (done(l)) return now - t < 3 * 3600000;       // keep just-finished launches for 3 h
    return t > now - 2 * 3600000;                     // drop stale "Go" entries
  });
  const regionMi = new Map();
  for (const r of state.feed?.regions || []) {
    if (state.loc && r.lat != null) regionMi.set(r.key, kmToMi(distanceKm(state.loc.lat, state.loc.lon, r.lat, r.lon)));
  }
  const rMi = l => regionMi.get(l.region.key) ?? distMi(l);
  let list = state.scope === "world" ? all.filter(l => l.location.country !== "US") : all.filter(l => l.location.country === "US");
  if (state.trip) {
    const from = dayStart(state.trip.from), to = dayStart(state.trip.to) + 86400000;
    list = list.filter(l => netMs(l) >= from && netMs(l) < to);
  }
  return list.sort((a, b) => {
    const ta = isTonight(a), tb = isTonight(b);
    if (ta !== tb) return ta ? -1 : 1;
    if (state.loc && state.scope !== "world") {
      const da = Math.round((rMi(a) ?? 1e9) / 25), db = Math.round((rMi(b) ?? 1e9) / 25);
      if (da !== db) return da - db;
    }
    return netMs(a) - netMs(b);
  });
}

// ---------------------------------------------------------------- shell
function renderShell() {
  app.innerHTML = `
  <div class="shell">
    <header class="hdr">
      <div class="brand">${LOGO}<span>LaunchBuddy</span></div>
      <button class="loc" data-loc></button>
    </header>
    <main class="list" id="list"></main>
  </div>`;
  app.onclick = onListClick;
  renderList();
}

function renderHeader() {
  const loc = app.querySelector("[data-loc]");
  if (!loc) return;
  loc.className = "loc" + (state.loc ? " on" : "");
  loc.innerHTML = `<i></i>${esc(state.loc?.label || "Set location")}`;
}

function rowHtml(l) {
  const w = whenCell(l);
  const mi = distMi(l);
  const open = state.open === l.id;
  const status = l.status.abbrev;
  const pill = l.isTest ? `<span class="pill test">Test</span>`
    : status === "Hold" ? `<span class="pill hold">Hold</span>`
    : done(l) ? `<span class="pill done">${esc(status)}</span>` : "";
  return `
  <section class="row ${open ? "open" : ""}" data-id="${esc(l.id)}">
    <button class="row-head" data-toggle aria-expanded="${open}">
      <div class="when-col"><div class="when-big mono ${w.live ? "live" : ""}" data-w="${esc(l.id)}">${esc(w.big)}</div><div class="when-small" data-ws="${esc(l.id)}">${esc(w.small)}</div></div>
      <div class="mid"><div class="name"><span style="overflow:hidden;text-overflow:ellipsis">${esc(title(l))}</span>${pill}</div>
        <div class="sub">${esc([l.rocket?.replace(/ Block 5$/, ""), padShort(l.pad.name), siteShort(l)].filter(Boolean).join(" · "))}</div></div>
      <div class="mi">${mi != null ? `${esc(fmtMi(mi))}<span>mi</span>` : ""}</div>
    </button>
    <div class="row-body"><div>${open ? bodyHtml(l) : ""}</div></div>
  </section>`;
}

function bestSpot(l) {
  const spots = state.spots.filter(s => s.region === l.region.key);
  if (!spots.length) return null;
  const near = state.loc && distMi(l) != null && distMi(l) < 80;
  const ranked = spots.map(s => ({
    ...s,
    fromYou: state.loc ? kmToMi(distanceKm(state.loc.lat, state.loc.lon, s.lat, s.lon)) : null,
    fromPad: kmToMi(distanceKm(s.lat, s.lon, l.pad.lat, l.pad.lon)),
  }));
  // Nearby: the closest good spot to you. Visitors planning: the closest free spot to the pad.
  ranked.sort((a, b) => near ? (a.fromYou - b.fromYou) : ((a.cost === "free" ? 0 : 10) + a.fromPad) - ((b.cost === "free" ? 0 : 10) + b.fromPad));
  return { best: ranked[0], all: ranked };
}

const costLabel = c => (c === "free" ? "Free" : c === "ticketed" ? "Tickets" : "Fee");
const dirUrl = s => isIOS
  ? `https://maps.apple.com/?daddr=${s.lat},${s.lon}&q=${encodeURIComponent(s.name)}`
  : `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}`;

// Which viewing spot is selected for a launch (defaults to the best one).
function selectedSpot(l) {
  const r = bestSpot(l);
  if (!r) return null;
  const id = state.spotSel?.[l.id];
  const i = Math.max(0, r.all.findIndex(s => s.id === id));
  return { spot: r.all[i], index: i, all: r.all };
}

function spotTileHtml(l) {
  const sel = selectedSpot(l);
  if (!sel) return `<div class="spot-tile empty-tile">No viewing spots added for ${esc(siteShort(l))} yet. Any open beach or high ground facing the launch site works.</div>`;
  const s = sel.spot;
  const look = compassWord(bearing(s.lat, s.lon, l.pad.lat, l.pad.lon));
  return `
  <div class="spot-tile">
    <div class="st-info">
      <div class="st-name"><span>${esc(s.name)}</span><span class="cost ${s.cost === "free" ? "free" : ""}">${esc(costLabel(s.cost))}</span></div>
      <div class="st-meta">${s.fromYou != null ? `<b>${esc(fmtMi(s.fromYou))} mi</b> away · ` : ""}${esc(fmtMi(s.fromPad))} mi to pad · look ${esc(look)}</div>
      <div class="st-note">${esc(s.notes)}</div>
      ${sel.all.length > 1 ? (hasPass() ? `<div class="st-nav">
        <button class="nav-btn" data-spot-step="-1" aria-label="Previous spot">${ICON.prev}</button>
        <span>${sel.index + 1} of ${sel.all.length}</span>
        <button class="nav-btn" data-spot-step="1" aria-label="Next spot">${ICON.next}</button>
      </div>` : `<div class="st-nav"><button class="lock-link" data-pass="spots">🔒 ${sel.all.length - 1} more viewing spots</button></div>`) : ""}
    </div>
    <a class="go-btn" href="${dirUrl(s)}" target="_blank" rel="noopener" aria-label="Directions to ${esc(s.name)}">${ICON.go}<span>Go</span></a>
  </div>`;
}

// The master indicator: one word anyone can read, four checks behind it.
// The worker's Monitor computes it; offline we compute a fallback from what we have.
function nominalOf(l) {
  const live = state.live?.[l.id];
  let nom = live?.nominal || computeNominal(l, { checkedAt: live?.checkedAt || state.feed?.fetchedAt });
  const st = liveStatus(l);                       // compared with the time this person planned around
  if (st.label === "Scrubbed" && nom.word !== "SCRUBBED") nom = { ...nom, level: "bad", word: "SCRUBBED", line: st.detail };
  return { nom, st, offline: live?.ok === false };
}

function nominalHtml(l) {
  const { nom, st, offline } = nominalOf(l);
  const lvl = nom.level === "done" ? "ok" : nom.level;
  const news = st.shiftMin !== 0 || st.label === "Scrubbed" ? `<div class="nom-news ${st.tone}"><b>${esc(st.label)}</b> ${esc(st.detail)}</div>` : "";
  const events = (state.live?.[l.id]?.events || []).slice(0, 3);
  return `
  <details class="nom lvl-${lvl}" data-nom="${esc(l.id)}">
    <summary>
      <span class="nom-word">${esc(nom.word)}</span>
      <span class="nom-line">${esc(offline ? "Offline: showing last known" : nom.line)}</span>
      <span class="nom-dots">${nom.checks.map(c => `<i class="${c.state}" title="${esc(c.label)}"></i>`).join("")}</span>
    </summary>
    <ul class="nom-list">${nom.checks.map(c => `<li class="${c.state}"><i></i><b>${esc(c.label)}</b><span>${esc(c.text)}</span></li>`).join("")}
      ${events.map(e => `<li class="ev"><i></i><b>${esc(new Date(e.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}</b><span>${esc(e.text.replace(/\s*\(.*\)$/, ""))}</span></li>`).join("")}
    </ul>
  </details>${news}`;
}

// What the map's rings mean, and where you stand. Works even if the map can't load.
function mapKeyHtml(l) {
  const vr = viewRange(l);
  const mi = distMi(l);
  const where = mi == null ? "" : mi <= vr.liftoffMi ? `<b class="g">You're close enough to see liftoff.</b>` : mi <= vr.clearMi ? `<b class="g">You're in the clear-view zone.</b>` : mi <= vr.maxMi ? `<b>You're in range: it'll be small and low.</b>` : `<b class="r">Too far to see from where you are.</b>`;
  return `${where}<span><i class="k1"></i>${vr.liftoffMi} mi see liftoff</span><span><i class="k2"></i>${vr.clearMi} mi clear view</span><span><i class="k3"></i>up to ${vr.maxMi} mi ${vr.light.kind === "day" ? "in daylight" : vr.light.kind === "twilight" ? "(twilight glow)" : "at night"}</span>${l.trajectory?.azimuthDeg != null ? `<span><i class="k4"></i>flight path</span>` : ""}`;
}

function bodyHtml(l) {
  const on = alertsOn(l.id);
  return `
  <div class="body-inner">
    <div data-status="${esc(l.id)}">${done(l) ? "" : nominalHtml(l)}</div>
    ${hasTime(l) && !done(l) ? `<div class="cd-big mono" data-big="${esc(l.id)}">${esc(bigClock(l) || "")}</div>` : ""}
    <div class="cd-when" data-when-line="${esc(l.id)}">${esc(whenLine(l))}</div>
    <div class="mini-map" id="map-${esc(l.id)}"></div>
    <div class="map-key">${mapKeyHtml(l)}</div>
    <div data-tile="${esc(l.id)}">${spotTileHtml(l)}</div>
    <div class="btns">
      <a class="btn primary" data-view href="#/view/${encodeURIComponent(l.id)}">${ICON.scope}<span>Open viewfinder</span></a>
      <button class="btn icon ${on ? "on" : ""}" data-alerts aria-label="${on ? "Alerts on" : "Alert me if it changes"}" aria-pressed="${on}">${ICON.bell}</button>
      <button class="btn icon" data-share aria-label="Share">${ICON.share}</button>
    </div>
    <div class="wx" id="wx-${esc(l.id)}"></div>
  </div>`;
}

// Change the selected spot: refresh the tile and the map pins, and bring it into view.
function selectSpot(l, spotId, { pan = true } = {}) {
  state.spotSel = { ...(state.spotSel || {}), [l.id]: spotId };
  const tile = document.querySelector(`[data-tile="${CSS.escape(l.id)}"]`);
  if (tile) tile.innerHTML = spotTileHtml(l);
  if (map && map._lbId === l.id && map._lbMarkers) {
    for (const [id, m] of Object.entries(map._lbMarkers)) m.setIcon(map._lbPin(id === spotId ? "spot sel" : "spot", id === spotId ? 26 : 18));
    const m = map._lbMarkers[spotId];
    if (pan && m && !map.getBounds().pad(-0.15).contains(m.getLatLng())) map.panTo(m.getLatLng());
    m?.setZIndexOffset(1000);
  }
}

// Fold a small live update into the saved feed so every screen agrees.
function mergeLive(slimL) {
  const l = findLaunch(slimL.id);
  if (l) Object.assign(l, slimL);
  return l;
}

function refreshStatus(id) {
  const l = findLaunch(id);
  const el = document.querySelector(`[data-status="${CSS.escape(id)}"]`);
  if (!l || !el) return;
  const wasOpen = el.querySelector("details")?.open;
  el.innerHTML = done(l) ? "" : nominalHtml(l);
  if (wasOpen) el.querySelector("details").open = true;
  const w = document.querySelector(`[data-when-line="${CSS.escape(id)}"]`);
  if (w) w.textContent = whenLine(l);
}

// Keep the open launch's time and status current with ~0.5 KB polls.
function syncOpenWatch() {
  const id = route().name === "view" ? null : state.open;
  if (id === openWatchId) return;
  openWatch?.(); openWatch = null; openWatchId = id;
  const l = id && findLaunch(id);
  if (!l || done(l)) return;
  remember(l);
  openWatch = watchLaunch(l, d => {
    const prev = state.live?.[id] || {};
    state.live = { ...(state.live || {}), [id]: d.ok ? { ok: true, checkedAt: d.checkedAt, nominal: d.nominal, verify: d.verify, wx: d.wx, events: d.events } : { ...prev, ok: false } };
    if (d.ok) mergeLive(d.launch);
    refreshStatus(id);
    if (d.ok && !d.wx) loadForecast(findLaunch(id)); // the worker has no forecast yet: ask NWS directly
  });
}

function renderList({ keepMap = false } = {}) {
  renderHeader();
  const listEl = document.getElementById("list");
  if (!listEl) return;
  const prevScroll = listEl.scrollTop;
  const launches = visibleLaunches();

  // Open the top launch by default so the first screen already answers "when / where".
  if (!state.userClosed && launches.length && (!state.picked || !launches.some(l => l.id === state.open))) state.open = launches[0].id;

  let html = "";
  if (!state.loc) html += `<div class="notice">📍 <span>See <b>how far</b> each launch is and where to watch.</span><button class="btn" data-loc>Set</button></div>`;
  if (state.feed && state.via === "cache") html += `<div class="notice warn">⚠️ <span>Offline: showing saved launches.</span><button class="btn" data-retry>Retry</button></div>`;
  if (state.scope === "world") html += `<div class="strip">🌍 <span>Launches outside the US</span><button data-scope="us">Back to US</button></div>`;
  if (state.trip) html += `<div class="strip">🧳 <span>Your trip: <b>${esc(tripLabel(state.trip))}</b> · ${launches.length} launch${launches.length === 1 ? "" : "es"}</span><button data-trip>Change</button><button data-trip-clear aria-label="Clear trip">✕</button></div>`;
  else if (!launches.some(l => isTonight(l)) && state.feed) html += `<button class="strip plan" data-trip>🗓️ <span><b>Planning a trip?</b> Pick your dates and see what's launching.</span><span class="chev">›</span></button>`;

  if (!state.feed && state.loading) html += `<div class="skel"></div><div class="skel"></div><div class="skel"></div>`;
  else if (!state.feed) html += `<div class="empty"><div class="big">📡</div>Can't reach launch data right now.<br><button class="btn" data-retry>Try again</button></div>`;
  else if (!launches.length) html += `<div class="empty"><div class="big">🌙</div>${state.trip ? "No launches scheduled for those dates yet. Dates fill in about a month ahead, so check back." : "No launches scheduled right now."}<br>${state.trip ? `<button class="btn" data-trip>Change dates</button>` : ""}</div>`;
  else html += launches.map(rowHtml).join("");

  if (state.feed && state.scope === "us") {
    const others = (state.feed.launches || []).filter(l => l.location.country !== "US" && hasDay(l) && !done(l) && netMs(l) > Date.now()).length;
    if (others) html += `<button class="more-link" data-scope="world">Launches in other countries (${others}) ›</button>`;
  }
  if (state.feed) {
    const mins = Math.round((Date.now() - new Date(state.feed.fetchedAt).getTime()) / 60000);
    html += `<div class="foot">Data: <a href="https://thespacedevs.com/llapi" target="_blank" rel="noopener">Launch Library 2</a> · updated ${mins < 1 ? "just now" : mins + " min ago"}<br>Launch times change often. Check again on the day.</div>`;
  }

  const openId = state.open;
  if (!(keepMap && map && map._lbId === openId)) destroyMap();
  const keptMap = map ? document.getElementById(`map-${openId}`) : null;
  listEl.innerHTML = html;
  listEl.scrollTop = prevScroll;
  if (openId) {
    const slot = document.getElementById(`map-${openId}`);
    if (slot && keptMap && map) { slot.replaceWith(keptMap); map.invalidateSize(); }
    else if (slot) drawMap(findLaunch(openId));
  }
  startTicker();
  syncOpenWatch();
}

const findLaunch = id => state.feed?.launches.find(l => l.id === id) || null;

function toggle(id) {
  const listEl = document.getElementById("list");
  const prev = state.open;
  state.open = prev === id ? null : id;
  state.userClosed = state.open === null;
  state.picked = true;
  history.replaceState(null, "", state.open ? `#/l/${encodeURIComponent(state.open)}` : "#/");
  destroyMap();
  // Update only the two affected rows so the animation is smooth.
  for (const rid of [prev, state.open]) {
    if (!rid) continue;
    const row = listEl.querySelector(`.row[data-id="${CSS.escape(rid)}"]`);
    const l = findLaunch(rid);
    if (!row || !l) continue;
    const open = rid === state.open;
    const body = row.querySelector(".row-body > div");
    if (open) body.innerHTML = bodyHtml(l);
    row.classList.toggle("open", open);
    row.querySelector("[data-toggle]").setAttribute("aria-expanded", String(open));
    if (!open) setTimeout(() => { if (state.open !== rid) body.innerHTML = ""; }, 380);
  }
  if (!state.open) syncOpenWatch();
  if (state.open) {
    const l = findLaunch(state.open);
    const row = listEl.querySelector(`.row[data-id="${CSS.escape(state.open)}"]`);
    drawMap(l);
    syncOpenWatch();
    setTimeout(() => {
      const r = row.getBoundingClientRect(), lr = listEl.getBoundingClientRect();
      if (r.bottom > lr.bottom || r.top < lr.top) listEl.scrollBy({ top: r.top - lr.top - 8, behavior: "smooth" });
    }, 360);
  }
}

function onListClick(e) {
  // iPhones only allow compass access from a tap, so ask right here, then open the viewfinder.
  if (e.target.closest("[data-view]") && typeof window.DeviceOrientationEvent?.requestPermission === "function") {
    DeviceOrientationEvent.requestPermission().catch(() => {});
  }
  const t = e.target.closest("[data-toggle],[data-scope],[data-loc],[data-retry],[data-alerts],[data-share],[data-spot-step],[data-pass],[data-trip],[data-trip-clear]");
  if (!t) return;
  if (t.dataset.pass != null) return openPassSheet(t.dataset.pass);
  if (t.hasAttribute("data-trip")) return openTripSheet();
  if (t.hasAttribute("data-trip-clear")) { setTrip(null); return; }
  if (t.dataset.spotStep) {
    const l = findLaunch(t.closest(".row").dataset.id);
    const sel = l && selectedSpot(l);
    if (!sel) return;
    const n = sel.all.length;
    return selectSpot(l, sel.all[(sel.index + Number(t.dataset.spotStep) + n) % n].id);
  }
  if (t.hasAttribute("data-toggle")) return toggle(t.closest(".row").dataset.id);
  if (t.dataset.scope) {
    state.scope = t.dataset.scope;
    LS.set("lb_scope", state.scope);
    state.userClosed = false;
    state.picked = false;
    state.open = null;
    document.getElementById("list").scrollTop = 0;
    return renderList();
  }
  if (t.hasAttribute("data-loc")) return openLocationSheet();
  if (t.hasAttribute("data-retry")) { state.loading = true; renderList(); return sync(); }
  const l = findLaunch(t.closest(".row")?.dataset.id);
  if (!l) return;
  if (t.hasAttribute("data-alerts")) onAlertsTap(l, t);
  if (t.hasAttribute("data-share")) shareLaunch(l);
}

function startTicker() {
  clearInterval(tickTimer);
  tickTimer = setInterval(() => {
    const now = Date.now();
    document.querySelectorAll("[data-w]").forEach(el => {
      const l = findLaunch(el.dataset.w);
      if (!l) return;
      const w = whenCell(l, now);
      el.textContent = w.big;
      el.classList.toggle("live", w.live);
      const s = document.querySelector(`[data-ws="${CSS.escape(l.id)}"]`);
      if (s) s.textContent = w.small;
    });
    document.querySelectorAll("[data-big]").forEach(el => {
      const l = findLaunch(el.dataset.big);
      if (l) el.textContent = bigClock(l, now) || "";
    });
  }, 1000);
}

// ---------------------------------------------------------------- location
function setLoc(loc) {
  state.loc = loc;
  LS.set("lb_loc", loc);
  state.open = null;
  state.userClosed = false;
  state.picked = false;
  renderList();
}

function requestGps({ silent = false } = {}) {
  if (!navigator.geolocation) { if (!silent) toast("Location isn't available"); return; }
  navigator.geolocation.getCurrentPosition(
    p => setLoc({ lat: p.coords.latitude, lon: p.coords.longitude, label: "My location", mode: "gps" }),
    () => { if (!silent) toast("Location is off. Pick a city instead."); },
    { timeout: 10000, maximumAge: 600000 }
  );
}

async function refreshGpsIfAllowed() {
  if (state.loc?.mode !== "gps") return;
  try { if ((await navigator.permissions?.query({ name: "geolocation" }))?.state === "granted") requestGps({ silent: true }); } catch { /* ignore */ }
}

function openLocationSheet() {
  const cur = state.loc;
  sheetRoot.innerHTML = `<div class="sheet-bg"><div class="sheet" role="dialog" aria-modal="true">
    <h3>Where are you watching from?</h3>
    <button class="opt ${cur?.mode === "gps" ? "sel" : ""}" data-gps>📍 Use my current location</button>
    ${state.cities.map((c, i) => `<button class="opt ${cur?.label === c.name ? "sel" : ""}" data-city="${i}">${esc(c.name)}</button>`).join("")}
  </div></div>`;
  const bg = sheetRoot.firstElementChild;
  bg.onclick = e => {
    if (e.target === bg) return (sheetRoot.innerHTML = "");
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-gps")) requestGps();
    else if (b.dataset.city) { const c = state.cities[+b.dataset.city]; setLoc({ lat: c.lat, lon: c.lon, label: c.name, mode: "city" }); }
    sheetRoot.innerHTML = "";
  };
}


// ---------------------------------------------------------------- sheets
function openSheet(html, onClick) {
  sheetRoot.innerHTML = `<div class="sheet-bg"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  const bg = sheetRoot.firstElementChild;
  const close = () => (sheetRoot.innerHTML = "");
  bg.onclick = e => {
    if (e.target === bg || e.target.closest("[data-close]")) return close();
    onClick?.(e, close, bg);
  };
  return bg;
}

// Trip planning: pick arrival and departure dates; the list shows launches in that window.
function setTrip(trip) {
  state.trip = trip;
  LS.set("lb_trip", trip);
  state.open = null; state.userClosed = false; state.picked = false;
  renderList();
}
function openTripSheet() {
  const today = new Date().toISOString().slice(0, 10);
  const t = state.trip || { from: today, to: new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10) };
  const bg = openSheet(`
    <h3>When are you visiting?</h3>
    <p class="sheet-sub">We'll show the launches during your stay. Dates firm up about a month ahead.</p>
    <div class="trip-dates">
      <label>Arrive<input type="date" data-from value="${esc(t.from)}" min="${today}"></label>
      <label>Leave<input type="date" data-to value="${esc(t.to)}" min="${today}"></label>
    </div>
    <div class="sheet-btns"><button class="btn primary solid" data-save>Show my launches</button>${state.trip ? `<button class="btn" data-clear>Clear</button>` : ""}</div>`,
    (e, close, bg) => {
      if (e.target.closest("[data-clear]")) { close(); return setTrip(null); }
      if (!e.target.closest("[data-save]")) return;
      let from = bg.querySelector("[data-from]").value, to = bg.querySelector("[data-to]").value;
      if (!from) return;
      if (!to || to < from) to = from;
      close();
      setTrip({ from, to });
    });
  return bg;
}

// The Launch Pass: shown only when someone taps a paid feature. One price, one button.
const PASS_WHY = {
  alerts: "Get a heads-up if it's delayed, moved earlier, on hold or scrubbed.",
  spots: "See every viewing spot, not just the top pick.",
  viewfinder: "Add the flight path, altitude and speed to your viewfinder.",
};
function openPassSheet(reason = "") {
  const cfg = payConfig();
  openSheet(`
    <div class="pass-head"><span>🚀</span><div><h3>Launch Pass</h3><p>${esc(cfg.price)} once · yours on any phone</p></div></div>
    ${PASS_WHY[reason] ? `<p class="pass-why">${esc(PASS_WHY[reason])}</p>` : ""}
    <ul class="pass-list">
      <li><b>Alerts that matter</b>Delays, earlier times, holds and scrubs, verified before we send them</li>
      <li><b>Flight path &amp; telemetry</b>Altitude, speed and the path live in your viewfinder, even while you film</li>
      <li><b>Every viewing spot</b>Free, paid, family-friendly, with directions</li>
    </ul>
    <button class="btn primary solid big" data-buy>Get Launch Pass · ${esc(cfg.price)}</button>
    <p class="pass-fine">Apple Pay, Google Pay or card. No account, no subscription. New phone later? Tap Restore and use the same email.</p>
    <div class="sheet-btns"><button class="btn" data-restore>Restore purchase</button><button class="btn" data-close>Not now</button></div>`,
    async (e, close, bg) => {
      if (e.target.closest("[data-restore]")) return openRestoreSheet();
      const b = e.target.closest("[data-buy]");
      if (!b) return;
      b.disabled = true; b.textContent = "Opening secure checkout…";
      try { await startCheckout(); } catch (err) { b.disabled = false; b.textContent = `Get Launch Pass · ${cfg.price}`; toast(err.message); }
    });
}
function openRestoreSheet() {
  openSheet(`
    <h3>Restore your Launch Pass</h3>
    <p class="sheet-sub">Enter the email from your receipt. We'll send a link that turns your pass on for this phone.</p>
    <input class="field" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com" data-email value="${esc(passEmail() || "")}">
    <div class="sheet-btns"><button class="btn primary solid" data-send>Email me a link</button><button class="btn" data-close>Cancel</button></div>
    <p class="pass-fine" data-msg></p>`,
    async (e, close, bg) => {
      const b = e.target.closest("[data-send]");
      if (!b) return;
      const msg = bg.querySelector("[data-msg]");
      b.disabled = true;
      try {
        const r = await requestRestore(bg.querySelector("[data-email]").value);
        msg.textContent = r.ok ? r.message : r.error;
      } catch { msg.textContent = "No connection. Try again when you're online."; }
      b.disabled = false;
    });
}

// Alerts: the bell. Pass first, then the right path for this phone.
async function onAlertsTap(l, btn) {
  if (alertsOn(l.id)) {
    await disableAlerts(l.id);
    btn.classList.remove("on"); btn.setAttribute("aria-pressed", "false");
    return toast("Alerts off for this launch");
  }
  if (!hasPass()) return openPassSheet("alerts");
  const mode = pushMode();
  if (mode === "install") return openInstallSheet(l);
  if (mode === "none") return openCalendarSheet(l);
  btn.disabled = true;
  try {
    await enableAlerts(l.id);
    btn.classList.add("on"); btn.setAttribute("aria-pressed", "true");
    toast("Alerts on: we'll tell you if anything changes");
  } catch (err) {
    openCalendarSheet(l, err.message);
  } finally { btn.disabled = false; }
}

function openInstallSheet(l) {
  const chrome = iosBrowser === "chrome", other = iosBrowser !== "safari" && !chrome;
  const share = chrome ? "the <b>Share</b> icon in the address bar (top right)" : other ? "the browser's <b>Share</b> option" : "the <b>Share</b> button at the bottom";
  openSheet(`
    <h3>One step for alerts on iPhone</h3>
    <p class="sheet-sub">iPhones only send alerts from apps on your Home Screen. It takes 10 seconds and adds no App Store download.</p>
    <ol class="steps">
      <li>Tap ${share} <span class="kbd">⎋</span></li>
      <li>Choose <b>Add to Home Screen</b></li>
      <li>Open <b>LaunchBuddy</b> from your Home Screen and tap the 🔔 again</li>
    </ol>
    <p class="pass-fine">Your Launch Pass comes with you. If it doesn't, use Restore with your email.</p>
    <div class="sheet-btns"><button class="btn" data-cal>Use a calendar reminder instead</button><button class="btn" data-close>OK</button></div>`,
    (e, close) => { if (e.target.closest("[data-cal]")) { close(); addToCalendar(l); } });
}

function openCalendarSheet(l, why = "") {
  openSheet(`
    <h3>Remind me with my calendar</h3>
    <p class="sheet-sub">${esc(why || (iosTooOld() ? "This iPhone is too old for web alerts." : "This browser can't receive alerts."))} A calendar reminder 1 hour and 15 minutes before still works. It won't know about delays, so check the app before you leave.</p>
    <div class="sheet-btns"><button class="btn primary solid" data-cal>Add to calendar</button><button class="btn" data-close>Cancel</button></div>`,
    (e, close) => { if (e.target.closest("[data-cal]")) { close(); addToCalendar(l); } });
}

// ---------------------------------------------------------------- map
let leafletPromise = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    const css = Object.assign(document.createElement("link"), { rel: "stylesheet", href: "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css", integrity: "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=", crossOrigin: "" });
    const js = Object.assign(document.createElement("script"), { src: "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js", integrity: "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=", crossOrigin: "" });
    js.onload = () => resolve(window.L);
    js.onerror = () => { leafletPromise = null; reject(new Error("map")); };
    document.head.append(css, js);
  });
  return leafletPromise;
}

function destroyMap() {
  if (map) { map.remove(); map = null; }
}

async function drawMap(l) {
  if (!l) return;
  let L;
  try { L = await loadLeaflet(); } catch { return; }
  const el = document.getElementById(`map-${l.id}`);
  if (!el || state.open !== l.id || el._leaflet_id) return;
  destroyMap();
  map = L.map(el, { zoomControl: false, attributionControl: true, scrollWheelZoom: false, tap: false });
  map._lbId = l.id;
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
  const pin = (cls, size = 18) => L.divIcon({ className: "", html: `<div class="pin ${cls}"></div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
  map._lbPin = pin;
  const pts = [[l.pad.lat, l.pad.lon]];
  const vr = viewRange(l);
  const MI = 1609.34;
  // Viewing range: where you see liftoff itself, where the climb is clear, and the farthest it shows.
  L.circle([l.pad.lat, l.pad.lon], { radius: vr.maxMi * MI, color: "#5fb3ff", weight: 1, opacity: 0.5, dashArray: "2 6", fill: false, interactive: false }).addTo(map);
  L.circle([l.pad.lat, l.pad.lon], { radius: vr.clearMi * MI, color: "#2ee59d", weight: 1.2, opacity: 0.6, dashArray: "5 6", fillOpacity: 0.04, interactive: false }).addTo(map);
  L.circle([l.pad.lat, l.pad.lon], { radius: vr.liftoffMi * MI, color: "#2ee59d", weight: 1.5, opacity: 0.8, fillOpacity: 0.08, interactive: false }).addTo(map);
  // Flight direction as a cone; wider when we're less sure of it.
  if (l.trajectory?.azimuthDeg != null) {
    const az = l.trajectory.azimuthDeg;
    const spread = { high: 6, medium: 12, low: 22 }[l.trajectory.confidence] ?? 15;
    const fan = [];
    for (let a = -spread; a <= spread; a += spread / 4) { const q = destination(l.pad.lat, l.pad.lon, az + a, 120); fan.push([q.lat, q.lon]); }
    L.polygon([[l.pad.lat, l.pad.lon], ...fan, [l.pad.lat, l.pad.lon]], { color: "#ffbd3d", weight: 1, opacity: 0.7, fillColor: "#ffbd3d", fillOpacity: 0.16, interactive: false }).addTo(map);
    const line = [0, 30, 60, 120].map(km => { const q = destination(l.pad.lat, l.pad.lon, az, km); return [q.lat, q.lon]; });
    L.polyline(line, { color: "#ffbd3d", weight: 3, dashArray: "2 7", lineCap: "round", opacity: 0.95, interactive: false }).addTo(map);
  }
  L.marker([l.pad.lat, l.pad.lon], { icon: pin("pad", 14), keyboard: false }).addTo(map).bindTooltip(esc(padShort(l.pad.name)), { direction: "top", offset: [0, -8] });
  const sel = selectedSpot(l);
  map._lbMarkers = {};
  for (const s of sel?.all || []) {
    const on = s.id === sel.spot.id;
    const m = L.marker([s.lat, s.lon], { icon: pin(on ? "spot sel" : "spot", on ? 26 : 18), title: s.name, zIndexOffset: on ? 1000 : 0 }).addTo(map);
    m.on("click", () => selectSpot(l, s.id, { pan: false }));
    map._lbMarkers[s.id] = m;
    if (s.fromPad < 25) pts.push([s.lat, s.lon]);
  }
  if (state.loc && distanceKm(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon) < 45) {
    L.marker([state.loc.lat, state.loc.lon], { icon: pin("me", 14), interactive: false }).addTo(map);
    pts.push([state.loc.lat, state.loc.lon]);
  }
  if (pts.length > 1) map.fitBounds(pts, { padding: [22, 22], maxZoom: 12 });
  else map.setView(pts[0], 10);
}

// ---------------------------------------------------------------- weather (NWS, US only)
async function loadForecast(l) {
  if (!l || !hasTime(l) || l.location.country !== "US") return;
  const t = netMs(l);
  if (t - Date.now() > 6.5 * 86400000 || t < Date.now() - 3600000) return;
  try {
    const key = `wx:${l.pad.lat.toFixed(2)},${l.pad.lon.toFixed(2)}`;
    let periods = null;
    const cached = JSON.parse(sessionStorage.getItem(key) || "null");
    if (cached && Date.now() - cached.at < 30 * 60000) periods = cached.periods;
    if (!periods) {
      const pt = await (await fetch(`https://api.weather.gov/points/${l.pad.lat.toFixed(4)},${l.pad.lon.toFixed(4)}`)).json();
      const fc = await (await fetch(pt.properties.forecastHourly)).json();
      periods = fc.properties.periods.map(p => ({ s: p.startTime, e: p.endTime, txt: p.shortForecast, temp: p.temperature, unit: p.temperatureUnit }));
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), periods }));
    }
    const p = periods.find(x => new Date(x.s).getTime() <= t && t < new Date(x.e).getTime());
    const el = document.getElementById(`wx-${l.id}`);
    if (!p || !el) return;
    const odds = l.weatherProbability != null ? ` · ${Math.round(l.weatherProbability)}% launch weather go` : "";
    el.textContent = `${p.txt}, ${p.temp}°${p.unit} at launch${odds}`;
  } catch { /* forecast is optional */ }
}

// ---------------------------------------------------------------- remind & share
const launchUrl = l => `${location.origin}${location.pathname}#/l/${encodeURIComponent(l.id)}`;

function addToCalendar(l) {
  const d = new Date(l.net);
  const utc = x => `${x.getUTCFullYear()}${p2(x.getUTCMonth() + 1)}${p2(x.getUTCDate())}T${p2(x.getUTCHours())}${p2(x.getUTCMinutes())}00Z`;
  const ymd = x => `${x.getUTCFullYear()}${p2(x.getUTCMonth() + 1)}${p2(x.getUTCDate())}`;
  const e = s => String(s || "").replace(/\\/g, "\\\\").replace(/[,;]/g, m => "\\" + m).replace(/\n/g, "\\n");
  const timed = hasTime(l) || TIME_APPROX.has(l.netPrecision);
  const end = timed ? new Date(d.getTime() + 3600000) : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  const spot = selectedSpot(l)?.spot;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LaunchBuddy//EN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    `UID:${l.id}@launchbuddy`, `DTSTAMP:${utc(new Date())}`,
    timed ? `DTSTART:${utc(d)}` : `DTSTART;VALUE=DATE:${ymd(d)}`,
    timed ? `DTEND:${utc(end)}` : `DTEND;VALUE=DATE:${ymd(end)}`,
    `SUMMARY:${e(`🚀 ${title(l)} launch`)}`,
    `LOCATION:${e(spot ? `${spot.name}, ${spot.area}` : [l.pad.name, l.location.name].filter(Boolean).join(", "))}`,
    `DESCRIPTION:${e(`${l.rocket || ""} from ${padShort(l.pad.name)}.\nTimes change often. Latest: ${launchUrl(l)}`)}`,
    `URL:${launchUrl(l)}`,
    ...(timed ? ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Launch in 1 hour", "TRIGGER:-PT1H", "END:VALARM",
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Launch in 15 minutes", "TRIGGER:-PT15M", "END:VALARM"] : []),
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  if (isIOS) { location.href = "data:text/calendar;charset=utf-8," + encodeURIComponent(ics); return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar;charset=utf-8" }));
  a.download = `${title(l).replace(/[^\w-]+/g, "-")}.ics`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("Reminder added to your calendar file");
}

async function shareLaunch(l) {
  const data = { title: `${title(l)} launch`, text: `🚀 ${title(l)}: ${whenLine(l)}`, url: launchUrl(l) };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(data.url); toast("Link copied"); }
  } catch { /* cancelled */ }
}

// ---------------------------------------------------------------- routing
function route() {
  const [name, id] = location.hash.replace(/^#\/?/, "").split("/");
  return { name: name || "list", id: id ? decodeURIComponent(id) : null };
}

function onRoute() {
  teardown?.(); teardown = null;
  sheetRoot.innerHTML = "";
  const r = route();
  if (r.name === "view") {
    const l = findLaunch(r.id);
    if (!l) { location.replace("#/"); return; }
    destroyMap();
    clearInterval(tickTimer);
    syncOpenWatch();   // the viewfinder runs its own live polls
    app.onclick = null;
    teardown = mountViewer(app, l, {
      loc: state.loc,
      firmOf: hasTime,
      onLive: mergeLive,
      live: state.live?.[l.id] || null,
      paid: hasPass(),
      onUnlock: reason => openPassSheet(reason),
      title: title(l),
      sub: `${padShort(l.pad.name)}${distMi(l) != null ? ` · ${fmtMi(distMi(l))} mi away` : ""}`,
      onBack: () => { location.hash = `#/l/${encodeURIComponent(l.id)}`; },
    });
    return;
  }
  if ((r.name === "l" || r.name === "launch") && r.id) { state.open = r.id; state.userClosed = false; state.picked = true; }
  renderShell();
}

// ---------------------------------------------------------------- boot
const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#0d1220" stroke="#2ee59d" stroke-width="1.4" stroke-dasharray="3 2.2"/><path d="M16 5.5c3.2 2.8 4.6 6.6 4.6 10.3l-1.9 3.7h-5.4l-1.9-3.7c0-3.7 1.4-7.5 4.6-10.3z" fill="#f2f5fc"/><circle cx="16" cy="12.6" r="1.8" fill="#0d1220"/><path d="M13.3 19.5l-2.6 3.6 3.1-.9zM18.7 19.5l2.6 3.6-3.1-.9z" fill="#2ee59d"/><path d="M14.7 20.3h2.6L16 25.3z" fill="#ffbd3d"/></svg>`;

window.addEventListener("hashchange", onRoute);
onRoute();
// Back from Stripe checkout or a restore email?
handleReturn().then(r => { if (r) { toast(r.text); if (r.ok && route().name !== "view") renderList({ keepMap: true }); } });
refreshPass();
loadSpots().then(() => { if (route().name !== "view" && state.open) renderList({ keepMap: true }); });
sync();
refreshGpsIfAllowed();
// The whole feed only changes every 15 min at the worker; the open launch gets small live polls instead.
setInterval(() => { if (!document.hidden && route().name !== "view") sync(); }, 15 * 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && route().name !== "view" && Date.now() - state.lastSync > 10 * 60000) { sync(); refreshGpsIfAllowed(); }
});
window.addEventListener("online", () => sync());
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) navigator.serviceWorker.register("sw.js").catch(() => {});
