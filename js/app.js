import { loadFeed, cachedFeed } from "./feed.js";
import { distanceKm, kmToMi, bearing, compassWord, lighting, visibility, destination } from "./geo.js";
import { mountViewer } from "./viewer.js";

// ---------------------------------------------------------------- state
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const state = {
  feed: cachedFeed(),
  via: null,
  loading: true,
  error: null,
  lastSync: 0,
  spots: [],
  cities: [],
  loc: LS.get("lb_loc", null), // { lat, lon, label, mode: "gps" | "city" }
  filters: Object.assign({ when: "all", dist: 0, region: "all" }, LS.get("lb_filters", {})),
};
let teardown = null; // cleanup for the current screen
let tickTimer = null;

const app = document.getElementById("app");
const sheetRoot = document.getElementById("sheet-root");

// ---------------------------------------------------------------- utils
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, el = document) => el.querySelector(sel);
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

const TIME_PRECISE = new Set(["Second", "Minute"]);
const TIME_APPROX = new Set(["Hour", "Morning (local)", "Afternoon (local)"]);
const hasDay = l => TIME_PRECISE.has(l.netPrecision) || TIME_APPROX.has(l.netPrecision) || l.netPrecision === "Day" || (!l.netPrecision && l.firm);
const hasTime = l => TIME_PRECISE.has(l.netPrecision) || (!l.netPrecision && l.firm);
const netMs = l => new Date(l.net).getTime();

function statusClass(abbrev) {
  const a = (abbrev || "").toLowerCase();
  if (a === "go") return "s-go";
  if (a === "tbc") return "s-tbc";
  if (a === "hold") return "s-hold";
  if (a === "in flight") return "s-flight";
  if (a === "success") return "s-success";
  if (a.includes("fail")) return "s-failure";
  return "s-tbd";
}
function statusLabel(l) {
  const a = l.status.abbrev;
  if (a === "TBC") return "Likely";
  if (a === "In Flight") return "In flight";
  if (a === "Partial Failure") return "Partial fail";
  return a;
}

function fmtTime(d, tz) {
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", ...(tz ? { timeZone: tz, timeZoneName: "short" } : {}) });
}
function fmtDay(d, tz, opts = {}) {
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", ...(tz ? { timeZone: tz } : {}), ...opts });
}

// When it launches, worded honestly for how precise the date is.
function whenText(l, { long = false } = {}) {
  const d = new Date(l.net);
  const p = l.netPrecision;
  if (hasTime(l)) return `${fmtDay(d)}, ${fmtTime(d)}`;
  if (TIME_APPROX.has(p)) {
    if (p === "Morning (local)") return `${fmtDay(d, l.region.tz || undefined)}, morning`;
    if (p === "Afternoon (local)") return `${fmtDay(d, l.region.tz || undefined)}, afternoon`;
    return `${fmtDay(d)}, around ${d.toLocaleTimeString([], { hour: "numeric" })}`;
  }
  if (p === "Day") return `${fmtDay(d, "UTC")}${long ? " (time not set yet)" : ""}`;
  if (p === "Week") return `Week of ${fmtDay(d, "UTC", { weekday: undefined })}`;
  if (p === "Month") return d.toLocaleDateString([], { month: "long", year: "numeric", timeZone: "UTC" });
  if (p && p.startsWith("Quarter")) return `Q${p.slice(-1)} ${d.getUTCFullYear()}`;
  if (p === "First Half" || p === "1st Half") return `First half of ${d.getUTCFullYear()}`;
  if (p === "Second Half" || p === "2nd Half") return `Second half of ${d.getUTCFullYear()}`;
  if (p === "Year" || p === "Fiscal Year") return `Sometime in ${d.getUTCFullYear()}`;
  return fmtDay(d);
}

function countdownShort(l, now = Date.now()) {
  if (!hasDay(l)) return "";
  const s = Math.round((netMs(l) - now) / 1000);
  const a = Math.abs(s);
  const d = Math.floor(a / 86400), h = Math.floor((a % 86400) / 3600), m = Math.floor((a % 3600) / 60), sec = a % 60;
  if (s < 0) {
    if (a < 3600) return `${m}m ago`;
    if (a < 86400) return `${h}h ago`;
    return `${d}d ago`;
  }
  if (!hasTime(l)) return d >= 1 ? `in ${d}d` : "today";
  if (d > 0) return `in ${d}d ${h}h`;
  if (h > 0) return `in ${h}h ${m}m`;
  return `in ${m}:${String(sec).padStart(2, "0")}`;
}

function countdownBig(l, now = Date.now()) {
  const s = Math.round((netMs(l) - now) / 1000);
  const a = Math.abs(s);
  const d = Math.floor(a / 86400), h = Math.floor((a % 86400) / 3600), m = Math.floor((a % 3600) / 60), sec = a % 60;
  const hms = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `T${s > 0 ? "−" : "+"}${d > 0 ? d + "d " : ""}${hms}`;
}

function distanceTo(l) {
  if (!state.loc || l.pad.lat == null) return null;
  return kmToMi(distanceKm(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon));
}
const fmtMi = mi => (mi == null ? "" : mi < 10 ? `${mi.toFixed(1)} mi` : `${Math.round(mi).toLocaleString()} mi`);

function shortRegion(name = "") {
  return name.replace(/, People's Republic of China$/, ", China").replace(/, Republic of Kazakhstan$/, ", Kazakhstan")
    .replace(/, Federative Republic of Brazil$/, ", Brazil");
}

// ---------------------------------------------------------------- data
async function sync({ quiet = false } = {}) {
  if (state.syncing) return;
  state.syncing = true;
  state.lastSync = Date.now();
  const cur = route();
  const before = cur.name === "launch" ? findLaunch(cur.id) : null;
  const r = await loadFeed();
  state.syncing = false;
  const wasLoading = state.loading;
  state.loading = false;
  if (r.feed) state.feed = r.feed;
  state.via = r.via;
  state.error = r.error || null;
  // On a launch page, only redraw if that launch actually changed (keeps the map and scroll steady).
  if (cur.name === "launch" && quiet && !wasLoading) {
    const after = findLaunch(cur.id);
    if (before && after && before.lastUpdated === after.lastUpdated && before.status.abbrev === after.status.abbrev) return;
  }
  rerender();
}

async function loadSpots() {
  try {
    const res = await fetch("data/spots.json", { cache: "no-cache" });
    const data = await res.json();
    state.spots = data.spots || [];
    state.cities = data.cities || [];
  } catch { /* spots are a bonus; the app works without them */ }
}

function feedAgeText() {
  if (!state.feed?.fetchedAt) return "";
  const mins = Math.round((Date.now() - new Date(state.feed.fetchedAt).getTime()) / 60000);
  return mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
}

// ---------------------------------------------------------------- location
function setLoc(loc) {
  state.loc = loc;
  LS.set("lb_loc", loc);
  if (!loc && state.filters.dist) { state.filters.dist = 0; LS.set("lb_filters", state.filters); }
  rerender();
}

function requestGps({ silent = false } = {}) {
  if (!navigator.geolocation) { if (!silent) toast("Location isn't available on this device"); return; }
  navigator.geolocation.getCurrentPosition(
    pos => setLoc({ lat: pos.coords.latitude, lon: pos.coords.longitude, label: "My location", mode: "gps", at: Date.now() }),
    () => { if (!silent) toast("Location blocked. Pick a city instead."); },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 10 * 60 * 1000 }
  );
}

async function refreshGpsIfAllowed() {
  if (state.loc?.mode !== "gps") return;
  try {
    const p = await navigator.permissions?.query({ name: "geolocation" });
    if (p && p.state === "granted") requestGps({ silent: true });
  } catch { /* Safari before 16 has no permissions API */ }
}

function openLocationSheet() {
  const cur = state.loc;
  openSheet(`
    <h3>Where are you watching from?</h3>
    <button class="opt ${cur?.mode === "gps" ? "sel" : ""}" data-gps>📍 Use my current location</button>
    ${state.cities.map((c, i) => `<button class="opt ${cur?.label === c.name ? "sel" : ""}" data-city="${i}">${esc(c.name)}</button>`).join("")}
    ${cur ? `<button class="opt" data-clear><span class="muted">Clear location</span></button>` : ""}
  `, sheet => {
    sheet.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.hasAttribute("data-gps")) requestGps();
      else if (b.dataset.city) { const c = state.cities[+b.dataset.city]; setLoc({ lat: c.lat, lon: c.lon, label: c.name, mode: "city" }); }
      else if (b.hasAttribute("data-clear")) setLoc(null);
      closeSheet();
    });
  });
}

function openSheet(html, bind) {
  sheetRoot.innerHTML = `<div class="sheet-backdrop"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  const bd = sheetRoot.firstElementChild;
  bd.addEventListener("click", e => { if (e.target === bd) closeSheet(); });
  bind?.(bd.firstElementChild);
}
function closeSheet() { sheetRoot.innerHTML = ""; }

// ---------------------------------------------------------------- list screen
function filteredLaunches() {
  const f = state.filters;
  const now = Date.now();
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const endOfToday = startOfToday.getTime() + 86400000;
  return (state.feed?.launches || []).filter(l => {
    if (f.region === "us" && l.location.country !== "US") return false;
    if (f.region !== "all" && f.region !== "us" && l.region.key !== f.region) return false;
    if (f.dist && state.loc) {
      const mi = distanceTo(l);
      if (mi == null || mi > f.dist) return false;
    }
    if (f.when !== "all") {
      if (!hasDay(l)) return false;
      const t = netMs(l);
      if (f.when === "today" && !(t >= startOfToday.getTime() - 3 * 3600000 && t < endOfToday)) return false;
      if (f.when === "week" && t > now + 7 * 86400000) return false;
    }
    return true;
  });
}

function groupLaunches(list) {
  const now = Date.now();
  const sod = new Date(); sod.setHours(0, 0, 0, 0);
  const t0 = sod.getTime();
  const g = { recent: [], today: [], tomorrow: [], week: [], later: [], tbd: [] };
  for (const l of list) {
    const t = netMs(l);
    const a = l.status.abbrev;
    if ((a === "Success" || a.includes("Fail") || a === "In Flight") && t < now) {
      if (now - t < 24 * 3600000) g.recent.push(l);
      continue;
    }
    if (!hasDay(l)) { g.tbd.push(l); continue; }
    if (t < now - 6 * 3600000) continue; // stale "Go" entries long past T-0
    if (t < t0 + 86400000) g.today.push(l);
    else if (t < t0 + 2 * 86400000) g.tomorrow.push(l);
    else if (t < now + 7 * 86400000) g.week.push(l);
    else g.later.push(l);
  }
  const byTime = (a, b) => netMs(a) - netMs(b);
  Object.values(g).forEach(arr => arr.sort(byTime));
  g.recent.sort((a, b) => byTime(b, a));
  return g;
}

function launchCard(l, { highlight = false } = {}) {
  const mi = distanceTo(l);
  const firm = hasTime(l);
  const img = l.thumbUrl
    ? `<img class="thumb" src="${esc(l.thumbUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=&quot;thumb ph&quot;>🚀</div>'">`
    : `<div class="thumb ph">🚀</div>`;
  const cd = countdownShort(l);
  return `
  <a class="launch-card ${highlight ? "today" : ""}" href="#/launch/${encodeURIComponent(l.id)}">
    ${img}
    <div style="min-width:0">
      <div class="lc-top">
        <span class="status ${statusClass(l.status.abbrev)}">${esc(statusLabel(l))}</span>
        ${cd ? `<span class="lc-count mono ${firm ? "" : "soft"}" data-cd="${esc(l.id)}">${esc(cd)}</span>` : ""}
      </div>
      <div class="lc-title">${esc(l.mission || l.name)}</div>
      <div class="lc-sub">${esc([l.rocket, l.provider].filter(Boolean).join(" · "))}</div>
      <div class="lc-meta">
        <span><b>${esc(whenText(l))}</b></span>
        <span>${esc(shortRegion(l.region.name))}</span>
        ${mi != null ? `<span><b>${esc(fmtMi(mi))}</b> away</span>` : ""}
      </div>
    </div>
  </a>`;
}

function section(title, arr, opts = {}) {
  if (!arr.length) return "";
  return `<div class="section-h"><h2>${esc(title)}</h2><span class="count">${arr.length}</span></div>
    ${arr.map(l => launchCard(l, opts)).join("")}`;
}

function regionOptions() {
  const regions = state.feed?.regions || [];
  const withDist = regions.map(r => ({ ...r, mi: state.loc && r.lat != null ? kmToMi(distanceKm(state.loc.lat, state.loc.lon, r.lat, r.lon)) : null }));
  withDist.sort((a, b) => (a.mi != null && b.mi != null ? a.mi - b.mi : b.count - a.count));
  const f = state.filters.region;
  return `<option value="all" ${f === "all" ? "selected" : ""}>All sites</option>
    <option value="us" ${f === "us" ? "selected" : ""}>US sites</option>
    ${withDist.map(r => `<option value="${esc(r.key)}" ${f === r.key ? "selected" : ""}>${esc(shortRegion(r.name))}${r.mi != null ? ` · ${fmtMi(r.mi)}` : ""} (${r.count})</option>`).join("")}`;
}

function renderList() {
  state.tbdOpen = Boolean(window.__lbTbd);
  const f = state.filters;
  const feed = state.feed;
  const chip = (group, val, label, disabled = false) =>
    `<button class="chip" data-f="${group}" data-v="${val}" aria-pressed="${String(f[group]) === String(val)}" ${disabled ? "disabled" : ""}>${label}</button>`;

  let body = "";
  if (!feed && state.loading) {
    body = `<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>`;
  } else if (!feed) {
    body = `<div class="empty"><div class="big">📡</div>Couldn't reach launch data.<br>Check your connection and try again.<br><br><button class="btn" data-retry>Try again</button></div>`;
  } else {
    const g = groupLaunches(filteredLaunches());
    const total = g.recent.length + g.today.length + g.tomorrow.length + g.week.length + g.later.length + g.tbd.length;
    if (!total) {
      body = `<div class="empty"><div class="big">🔭</div>No launches match these filters.<br><br><button class="btn" data-reset>Show everything</button></div>`;
    } else {
      body = section("Today", g.today, { highlight: true }) +
        section("Just launched", g.recent) +
        section("Tomorrow", g.tomorrow) +
        section("Next 7 days", g.week) +
        section("Later", g.later) +
        (g.tbd.length ? `<details class="tbd" ${state.tbdOpen ? "open" : ""} ontoggle="window.__lbTbd=this.open"><summary><div class="section-h"><h2>Date not set yet</h2><span class="count">${g.tbd.length}</span></div></summary>
            ${g.tbd.map(l => launchCard(l)).join("")}</details>` : "");
    }
  }

  const banners = [];
  if (!state.loc) banners.push(`<div class="banner info">📍 Add your location to see how far away each launch is.<button class="btn small" data-loc>Set</button></div>`);
  if (feed && (state.via === "cache" || feed.stale)) banners.push(`<div class="banner warn">⚠️ Showing data from ${esc(feedAgeText())}. Can't reach the live feed right now.<button class="btn small" data-retry>Retry</button></div>`);

  app.innerHTML = `
  <div class="screen">
    <div class="topbar">
      <div class="brand">${LOGO}<span>LaunchBuddy</span></div>
      <button class="loc-pill ${state.loc ? "on" : ""}" data-loc><span class="dot"></span>${esc(state.loc?.label || "Set location")}</button>
    </div>
    <div class="filters">
      <div class="chip-row">
        ${chip("when", "all", "Upcoming")}${chip("when", "today", "Today")}${chip("when", "week", "This week")}
        <span class="sep"></span>
        <select class="chip-select ${f.region !== "all" ? "active" : ""}" data-region aria-label="Launch site">${regionOptions()}</select>
      </div>
      <div class="chip-row">
        ${chip("dist", 0, "Any distance")}${chip("dist", 50, "≤ 50 mi", !state.loc)}${chip("dist", 150, "≤ 150 mi", !state.loc)}${chip("dist", 500, "≤ 500 mi", !state.loc)}${chip("dist", 1500, "≤ 1,500 mi", !state.loc)}
      </div>
    </div>
    ${banners.join("")}
    ${body}
    <div class="footer-note">
      ${feed ? `Launch data: <a href="https://thespacedevs.com/llapi" target="_blank" rel="noopener">Launch Library 2</a> · updated ${esc(feedAgeText())}` : ""}
      ${state.syncing ? " · syncing…" : ""}<br>Times shown in your time zone.
    </div>
  </div>`;

  app.onclick = e => {
    const b = e.target.closest("[data-f],[data-loc],[data-retry],[data-reset]");
    if (!b) return;
    if (b.dataset.f) {
      const v = b.dataset.f === "dist" ? Number(b.dataset.v) : b.dataset.v;
      state.filters[b.dataset.f] = v;
      LS.set("lb_filters", state.filters);
      renderList();
    } else if (b.hasAttribute("data-loc")) openLocationSheet();
    else if (b.hasAttribute("data-retry")) { state.loading = true; sync(); renderList(); }
    else if (b.hasAttribute("data-reset")) { state.filters = { when: "all", dist: 0, region: "all" }; LS.set("lb_filters", state.filters); renderList(); }
  };
  $("[data-region]", app).onchange = e => { state.filters.region = e.target.value; LS.set("lb_filters", state.filters); renderList(); };

  startTicker(() => {
    const now = Date.now();
    app.querySelectorAll("[data-cd]").forEach(el => {
      const l = findLaunch(el.dataset.cd);
      if (l) el.textContent = countdownShort(l, now);
    });
  });
}

function startTicker(fn) {
  clearInterval(tickTimer);
  tickTimer = setInterval(fn, 1000);
}

const findLaunch = id => state.feed?.launches.find(l => l.id === id) || null;

// ---------------------------------------------------------------- detail screen
function renderDetail(id) {
  const l = findLaunch(id);
  if (!l) {
    app.innerHTML = `<div class="screen"><div class="topbar"><a class="icon-btn" href="#/">←</a></div>
      <div class="empty"><div class="big">${state.loading ? "⏳" : "🛰️"}</div>${state.loading ? "Loading launch…" : "This launch isn't in the schedule anymore."}<br><br><a class="btn" href="#/">See all launches</a></div></div>`;
    return;
  }
  const firm = hasTime(l);
  const mi = distanceTo(l);
  const d = new Date(l.net);
  const siteTz = l.region.tz;
  const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const showSiteTime = firm && siteTz && siteTz !== userTz;
  const light = l.pad.lat != null && hasDay(l) ? lighting(d, l.pad.lat, l.pad.lon) : null;

  // Your view
  let yourView = "";
  if (state.loc && l.pad.lat != null) {
    const km = distanceKm(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon);
    const brg = bearing(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon);
    const vis = visibility(kmToMi(km), firm || TIME_APPROX.has(l.netPrecision) ? light : null);
    const sound = Math.round((km * 1000) / 343);
    yourView = `
      <div class="panel">
        <h3>From ${esc(state.loc.label === "My location" ? "where you are" : state.loc.label)}</h3>
        <div class="stats">
          <div class="stat"><div class="k">Distance</div><div class="v">${esc(fmtMi(kmToMi(km)))}</div></div>
          <div class="stat"><div class="k">Look toward</div><div class="v">${compassWord(brg)} <small>${Math.round(brg)}°</small></div></div>
          <div class="stat"><div class="k">Visibility</div><div class="v">${esc(vis.label)}</div><div class="rating">${[1, 2, 3, 4, 5].map(i => `<i class="${i <= vis.score ? "on" : ""}"></i>`).join("")}</div></div>
          <div class="stat"><div class="k">Sound arrives</div><div class="v">${sound < 3600 ? `${Math.floor(sound / 60)}m ${String(sound % 60).padStart(2, "0")}s` : "—"} <small>${sound < 3600 ? "after liftoff" : "too far"}</small></div></div>
        </div>
        <p class="para" style="margin-top:10px">${esc(vis.detail)}${light && firm ? ` ${esc(light.label)}.` : ""}</p>
      </div>`;
  } else {
    yourView = `<div class="panel"><h3>From your location</h3><p class="para">Set your location to see distance, which way to look, and when the sound reaches you.</p>
      <button class="btn small" data-loc style="margin-top:10px">📍 Set location</button></div>`;
  }

  // Where to watch
  const spots = state.spots.filter(s => s.region === l.region.key && l.pad.lat != null)
    .map(s => ({ ...s, padMi: kmToMi(distanceKm(s.lat, s.lon, l.pad.lat, l.pad.lon)), look: bearing(s.lat, s.lon, l.pad.lat, l.pad.lon), youMi: state.loc ? kmToMi(distanceKm(state.loc.lat, state.loc.lon, s.lat, s.lon)) : null }))
    .sort((a, b) => a.padMi - b.padMi);
  const dirUrl = s => isIOS
    ? `https://maps.apple.com/?daddr=${s.lat},${s.lon}&q=${encodeURIComponent(s.name)}`
    : `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}`;
  const traj = l.trajectory;
  const spotsHtml = `
    <div class="panel">
      <h3>Where to watch</h3>
      ${l.pad.lat != null ? `<div id="map"></div>` : ""}
      ${traj?.azimuthDeg != null ? `<p class="para" style="margin-bottom:8px">🧭 Expected flight path: <b>${compassWord(traj.azimuthDeg)}</b> (${traj.azimuthDeg}°). ${esc(traj.note)}.${traj.confidence !== "high" ? " This is an estimate." : ""}</p>` : traj?.note ? `<p class="para" style="margin-bottom:8px">${esc(traj.note)}</p>` : ""}
      ${spots.length ? spots.map((s, i) => `
        <div class="spot">
          <div class="n">${i + 1}</div>
          <div>
            <div class="name">${esc(s.name)}</div>
            <div class="info">${esc(s.area)} · ${esc(fmtMi(s.padMi))} from pad · look ${compassWord(s.look)}${s.youMi != null ? ` · ${esc(fmtMi(s.youMi))} from you` : ""}</div>
            <div class="note">${esc(s.notes)}</div>
            <div class="tagline"><span class="tag ${s.cost === "free" ? "free" : ""}">${esc(s.cost === "free" ? "Free" : s.cost === "ticketed" ? "Tickets" : "Fee")}</span>${(s.tags || []).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>
          </div>
          <a class="btn small" href="${dirUrl(s)}" target="_blank" rel="noopener">Go</a>
        </div>`).join("")
      : `<p class="para">We haven't added viewing spots for ${esc(shortRegion(l.region.name))} yet. Look for a public beach, park or high ground with a clear, low horizon toward the launch site, and follow local road closures.</p>`}
    </div>`;

  const vids = l.videos || [];
  app.innerHTML = `
  <div class="screen">
    <div class="hero" style="${l.imageUrl ? `background-image:url('${esc(l.imageUrl)}')` : ""}">
      <div style="display:flex;justify-content:space-between">
        <a class="icon-btn" href="#/" aria-label="Back">←</a>
        <button class="icon-btn" data-share aria-label="Share">⤴</button>
      </div>
      <div>
        <h1>${esc(l.mission || l.name)}</h1>
        <div class="sub">${esc([l.rocket, l.provider].filter(Boolean).join(" · "))}</div>
        <div class="tags"><span class="status ${statusClass(l.status.abbrev)}">${esc(statusLabel(l))}</span>${l.webcastLive ? `<span class="status s-hold">● Live now</span>` : ""}</div>
      </div>
    </div>

    <div class="clock-card">
      ${hasDay(l) ? `<div class="clock-big mono ${firm ? "" : "soft"}" id="big-clock">${firm ? countdownBig(l) : esc(countdownShort(l))}</div>` : `<div class="clock-big soft">Date TBD</div>`}
      <div class="clock-when">${esc(whenText(l, { long: true }))}</div>
      ${showSiteTime ? `<div class="clock-note">${esc(fmtTime(d, siteTz))} at the launch site</div>` : ""}
      ${l.windowStart && l.windowEnd && l.windowStart !== l.windowEnd && firm ? `<div class="clock-note">Launch window ${esc(fmtTime(new Date(l.windowStart)))} – ${esc(fmtTime(new Date(l.windowEnd)))}</div>` : ""}
      <div class="clock-note">${esc(l.status.description || "")}</div>
    </div>

    <div class="actions">
      <a class="btn primary" href="#/view/${encodeURIComponent(l.id)}">🔭 Open viewfinder</a>
      <button class="btn" data-ics ${hasDay(l) ? "" : "disabled"}>📅 Add to calendar</button>
      ${vids.length ? `<a class="btn" href="${esc(vids[0].url)}" target="_blank" rel="noopener">▶ Watch live</a>` : `<button class="btn" data-share>⤴ Share</button>`}
    </div>

    ${yourView}

    <div class="panel" id="weather-panel">
      <h3>Weather</h3>
      ${l.weatherProbability != null ? `<div class="stats"><div class="stat"><div class="k">Launch weather</div><div class="v">${Math.round(l.weatherProbability)}% <small>chance it's go</small></div></div></div>` : ""}
      ${l.weatherConcerns ? `<p class="para" style="margin-top:6px">Concerns: ${esc(l.weatherConcerns)}</p>` : ""}
      <p class="para muted" id="wx-forecast" style="margin-top:6px">${hasTime(l) || TIME_APPROX.has(l.netPrecision) ? "Checking the forecast…" : "A forecast shows up once the launch date is set."}</p>
    </div>

    ${spotsHtml}

    <div class="panel">
      <h3>Mission</h3>
      ${l.description ? `<p class="para">${esc(l.description)}</p>` : ""}
      <dl class="kv-list" style="margin-top:10px">
        ${l.orbit ? `<dt>Orbit</dt><dd>${esc(l.orbit)}</dd>` : ""}
        ${l.pad.name ? `<dt>Pad</dt><dd>${esc(l.pad.name)}</dd>` : ""}
        ${l.location.name ? `<dt>Site</dt><dd>${esc(l.location.name)}</dd>` : ""}
        ${l.missionType ? `<dt>Type</dt><dd>${esc(l.missionType)}</dd>` : ""}
        ${l.lastUpdated ? `<dt>Updated</dt><dd>${esc(new Date(l.lastUpdated).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}</dd>` : ""}
      </dl>
    </div>
    <div class="footer-note">Launch times change often. Check again on launch day.</div>
  </div>`;

  app.onclick = e => {
    if (e.target.closest("[data-share]")) shareLaunch(l);
    else if (e.target.closest("[data-ics]")) addToCalendar(l);
    else if (e.target.closest("[data-loc]")) openLocationSheet();
  };

  if (hasDay(l)) {
    startTicker(() => {
      const el = document.getElementById("big-clock");
      if (el) el.textContent = firm ? countdownBig(l) : countdownShort(l);
    });
  }
  window.scrollTo(0, 0);
  if (l.pad.lat != null) drawMap(l, spots);
  loadForecast(l);
}

// ---------------------------------------------------------------- map (Leaflet, loaded on demand)
let leafletPromise = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
    css.integrity = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
    css.crossOrigin = "";
    document.head.appendChild(css);
    const js = document.createElement("script");
    js.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    js.integrity = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
    js.crossOrigin = "";
    js.onload = () => resolve(window.L);
    js.onerror = () => { leafletPromise = null; reject(new Error("map failed")); };
    document.head.appendChild(js);
  });
  return leafletPromise;
}

async function drawMap(l, spots) {
  const el = document.getElementById("map");
  if (!el) return;
  let L;
  try { L = await loadLeaflet(); } catch { el.remove(); return; }
  if (!document.body.contains(el)) return;
  const map = L.map(el, { zoomControl: false, attributionControl: true, scrollWheelZoom: false });
  // OpenStreetMap's free tiles are fine at small scale; switch to a paid tile provider
  // (MapTiler, Stadia, Mapbox) before heavy traffic. Darkened in CSS (.leaflet-tile-pane).
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  const pin = (cls, txt) => L.divIcon({ className: "", html: `<div class="map-pin ${cls}">${txt}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] });
  const pts = [[l.pad.lat, l.pad.lon]];
  L.marker([l.pad.lat, l.pad.lon], { icon: pin("pad", "🚀") }).addTo(map).bindPopup(esc(l.pad.name || "Launch pad"));
  if (l.trajectory?.azimuthDeg != null) {
    const line = [0, 20, 40, 60].map(km => { const p = destination(l.pad.lat, l.pad.lon, l.trajectory.azimuthDeg, km); return [p.lat, p.lon]; });
    L.polyline(line, { color: "#ffeb3b", weight: 3, dashArray: "6 6", opacity: 0.9 }).addTo(map);
  }
  spots.forEach((s, i) => {
    L.marker([s.lat, s.lon], { icon: pin("spot", i + 1) }).addTo(map).bindPopup(esc(s.name));
    pts.push([s.lat, s.lon]);
  });
  if (state.loc && distanceKm(state.loc.lat, state.loc.lon, l.pad.lat, l.pad.lon) < 45) {
    L.marker([state.loc.lat, state.loc.lon], { icon: pin("me", "") }).addTo(map).bindPopup("You");
    pts.push([state.loc.lat, state.loc.lon]);
  }
  if (pts.length > 1) map.fitBounds(pts, { padding: [24, 24], maxZoom: 12 });
  else map.setView(pts[0], 10);
}

// ---------------------------------------------------------------- weather (US National Weather Service)
async function loadForecast(l) {
  const out = document.getElementById("wx-forecast");
  if (!out) return;
  const t = netMs(l);
  const precise = hasTime(l) || TIME_APPROX.has(l.netPrecision);
  if (!precise) return;
  if (l.location.country !== "US" || l.pad.lat == null) { out.textContent = "Detailed forecasts are only available for US launch sites."; return; }
  if (t - Date.now() > 6.5 * 86400000) { out.textContent = "The forecast will be available about 6 days before launch."; return; }
  if (t < Date.now() - 3600000) { out.textContent = ""; return; }
  try {
    const key = `wx:${l.pad.lat.toFixed(2)},${l.pad.lon.toFixed(2)}`;
    let periods = null;
    const cached = JSON.parse(sessionStorage.getItem(key) || "null");
    if (cached && Date.now() - cached.at < 30 * 60000) periods = cached.periods;
    if (!periods) {
      const pt = await (await fetch(`https://api.weather.gov/points/${l.pad.lat.toFixed(4)},${l.pad.lon.toFixed(4)}`)).json();
      const fc = await (await fetch(pt.properties.forecastHourly)).json();
      periods = fc.properties.periods.map(p => ({ s: p.startTime, e: p.endTime, txt: p.shortForecast, temp: p.temperature, unit: p.temperatureUnit, wind: p.windSpeed, dir: p.windDirection, pop: p.probabilityOfPrecipitation?.value }));
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), periods }));
    }
    const p = periods.find(x => new Date(x.s).getTime() <= t && t < new Date(x.e).getTime());
    if (!document.body.contains(out)) return;
    out.classList.remove("muted");
    out.innerHTML = p
      ? `At launch time: <b>${esc(p.txt)}</b>, ${esc(p.temp)}°${esc(p.unit)}, wind ${esc(p.dir)} ${esc(p.wind)}${p.pop != null ? `, ${esc(p.pop)}% chance of rain` : ""}. <span class="dim">(National Weather Service)</span>`
      : "No forecast for launch time yet.";
  } catch {
    out.textContent = "Couldn't load the forecast right now.";
  }
}

// ---------------------------------------------------------------- calendar & share
function launchUrl(l) {
  return `${location.origin}${location.pathname}#/launch/${encodeURIComponent(l.id)}`;
}

function addToCalendar(l) {
  const pad = n => String(n).padStart(2, "0");
  const utc = d => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
  const icsEsc = s => String(s || "").replace(/\\/g, "\\\\").replace(/[,;]/g, m => "\\" + m).replace(/\n/g, "\\n");
  const d = new Date(l.net);
  const timed = hasTime(l) || TIME_APPROX.has(l.netPrecision);
  const start = timed ? `DTSTART:${utc(d)}` : `DTSTART;VALUE=DATE:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const endD = timed ? new Date(d.getTime() + 3600000) : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  const end = timed ? `DTEND:${utc(endD)}` : `DTEND;VALUE=DATE:${endD.getUTCFullYear()}${pad(endD.getUTCMonth() + 1)}${pad(endD.getUTCDate())}`;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//LaunchBuddy//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${l.id}@launchbuddy`, `DTSTAMP:${utc(new Date())}`, start, end,
    `SUMMARY:${icsEsc("🚀 " + (l.mission || l.name) + " launch")}`,
    `LOCATION:${icsEsc([l.pad.name, l.location.name].filter(Boolean).join(", "))}`,
    `DESCRIPTION:${icsEsc(`${l.rocket || ""} · ${l.provider || ""}\nLaunch times change often. Check the latest: ${launchUrl(l)}`)}`,
    `URL:${launchUrl(l)}`,
    ...(timed ? ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Launch in 1 hour", "TRIGGER:-PT1H", "END:VALARM"] : []),
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const file = new File([blob], "launch.ics", { type: "text/calendar" });
  if (isIOS) {
    location.href = "data:text/calendar;charset=utf-8," + encodeURIComponent(ics);
  } else if (navigator.canShare?.({ files: [file] }) && /Android/.test(navigator.userAgent)) {
    navigator.share({ files: [file], title: l.mission || l.name }).catch(() => {});
  } else {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(l.mission || "launch").replace(/[^\w-]+/g, "-")}.ics`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
}

async function shareLaunch(l) {
  const data = { title: `${l.mission || l.name} launch`, text: `🚀 ${l.mission || l.name}: ${whenText(l)}`, url: launchUrl(l) };
  try {
    if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(data.url); toast("Link copied"); }
  } catch { /* user cancelled */ }
}

// ---------------------------------------------------------------- viewer
function renderViewer(id) {
  const l = findLaunch(id);
  if (!l) { location.hash = "#/"; return; }
  if (l.pad.lat == null) { toast("No pad location for this launch"); location.hash = `#/launch/${encodeURIComponent(id)}`; return; }
  clearInterval(tickTimer);
  teardown = mountViewer(app, l, {
    loc: state.loc,
    onBack: () => { history.length > 1 ? history.back() : (location.hash = `#/launch/${encodeURIComponent(id)}`); },
    isFirm: hasTime(l),
  });
}

// ---------------------------------------------------------------- router
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  const [name, id] = h.split("/");
  return { name: name || "list", id: id ? decodeURIComponent(id) : null };
}

function rerender() {
  const r = route();
  if (r.name === "view") return; // the viewer manages itself; don't rebuild it mid-use
  if (r.name === "launch") return renderDetail(r.id);
  renderList();
}

function onRoute() {
  teardown?.(); teardown = null;
  closeSheet();
  app.onclick = null;
  const r = route();
  document.body.classList.toggle("in-viewer", r.name === "view");
  if (r.name === "view") renderViewer(r.id);
  else if (r.name === "launch") renderDetail(r.id);
  else renderList();
}

// ---------------------------------------------------------------- boot
const LOGO = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#0f1626" stroke="#00e676" stroke-width="1.5"/><path d="M16 5c3.5 3 5 7 5 11l-2 4h-6l-2-4c0-4 1.5-8 5-11z" fill="#eef2fb"/><circle cx="16" cy="13" r="2" fill="#0f1626"/><path d="M13 20l-3 4 3.5-1zM19 20l3 4-3.5-1z" fill="#00e676"/><path d="M14.5 21h3l-1.5 5z" fill="#ffb300"/></svg>`;

window.addEventListener("hashchange", onRoute);
onRoute();
loadSpots().then(() => { if (route().name !== "view") rerender(); });
sync();
refreshGpsIfAllowed();

// Keep data fresh with no taps: every 5 min while open, and whenever the app comes back to the front.
setInterval(() => { if (!document.hidden) sync({ quiet: true }); }, 5 * 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - state.lastSync > 60 * 1000) { sync({ quiet: true }); refreshGpsIfAllowed(); }
});
window.addEventListener("online", () => sync({ quiet: true }));

if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
