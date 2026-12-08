// Viewfinder: a floating marker sits on the pad (then rides the rocket's expected path)
// over the live camera, or over a drawn horizon and compass if the camera is off.
// Live status (delays, holds, scrubs) is polled in small pieces so the countdown stays honest.
import { distanceKm, bearing, wrap180, skyPosition, ASCENT, compassWord } from "./geo.js";
import { watchLaunch, liveStatus, freshness, remember } from "./live.js";
import { computeNominal } from "../shared/nominal.js";

const PATH_END = 150;                        // seconds of predicted flight we draw
// Phone main cameras see about 69° across the sensor's long side. What actually shows on
// screen depends on the video shape and how it's cropped to fill the screen; see fov().
const SENSOR_LONG_FOV = 69;
const RAD = Math.PI / 180;

function ascentAt(t) {
  if (t <= 0) return ASCENT[0];
  for (let i = 1; i < ASCENT.length; i++) {
    const a = ASCENT[i - 1], b = ASCENT[i];
    if (t <= b.t) {
      const k = (t - a.t) / (b.t - a.t);
      return { t, downrangeKm: a.downrangeKm + k * (b.downrangeKm - a.downrangeKm), altKm: a.altKm + k * (b.altKm - a.altKm) };
    }
  }
  return ASCENT[ASCENT.length - 1];
}

const p2 = n => String(n).padStart(2, "0");
function clock(sec) {
  const a = Math.abs(Math.round(sec));
  const d = Math.floor(a / 86400), h = Math.floor((a % 86400) / 3600), m = Math.floor((a % 3600) / 60), s = a % 60;
  const sign = sec > 0 ? "T−" : "T+";
  if (d) return `${sign}${d}d ${h}h`;
  return `${sign}${h ? h + ":" + p2(m) : m}:${p2(s)}`;
}
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const hm = ms => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Estimated flight numbers from the typical ascent profile (no rocket shares live telemetry
// publicly in a form we can use, so these are clearly marked "est.").
function flightAt(t) {
  const a = ascentAt(Math.max(0, t)), b = ascentAt(Math.max(0, t) + 1);
  const kmPerS = Math.hypot(b.downrangeKm - a.downrangeKm, b.altKm - a.altKm);
  return { altKm: a.altKm, downKm: a.downrangeKm, mph: kmPerS * 3600 * 0.621371 };
}
const fmtAlt = km => { const ft = km * 3280.84; return ft < 100000 ? `${(Math.round(ft / 100) * 100).toLocaleString()} ft` : `${(km * 0.621371).toFixed(1)} mi`; };
const fmtMi = km => { const m = km * 0.621371; return m < 10 ? m.toFixed(1) : Math.round(m).toLocaleString(); };

export function mountViewer(root, launch, { loc, onBack, firmOf, title, sub, onLive, live = null, paid = true, onUnlock }) {
  const pad = launch.pad;
  const az = launch.trajectory?.azimuthDeg ?? null;
  remember(launch);                          // the time they planned around, for "Delayed 12 min"
  let L = launch, liftoff = new Date(L.net).getTime(), isFirm = firmOf(L);
  let liveOk = live?.ok ?? null, checkedAt = live?.checkedAt || null, lastKey = null, nominal = live?.nominal || null;

  root.onclick = null;
  root.innerHTML = `
  <div class="vf">
    <video playsinline muted autoplay></video>
    <canvas class="vf-sky"></canvas>
    <div class="vf-shade"></div>
    <div class="vf-target"><div class="arrow"></div><div class="dot"></div><div class="lbl">Pad</div></div>
    <div class="vf-ring"></div>
    <div class="vf-hint"><b>Starting…</b><span></span><button class="btn" data-perm style="display:none;margin:10px auto 0;pointer-events:auto">Turn on compass</button></div>

    <div class="vf-top">
      <button class="vf-x" data-back aria-label="Close">✕</button>
      <div class="vf-title"><b>${esc(title)}${launch.isTest ? ` <span class="pill test">Test</span>` : ""}</b><span>${esc(sub)}</span></div>
      <a class="vf-stream" data-stream target="_blank" rel="noopener" style="display:none">▶ Stream</a>
    </div>
    <div class="vf-status" data-status><i></i><span></span></div>
    <div class="vf-alert" data-alert><b></b><span></span></div>
    <div class="vf-rectime mono" data-rectime>● 0:00</div>
    ${paid ? `<div class="vf-tele mono" data-tele></div>` : `<button class="vf-lock" data-unlock>🔒 Flight path, altitude &amp; speed</button>`}

    <div class="vf-bottom">
      <div class="vf-cd mono" data-cd>--:--</div>
      <div class="vf-when" data-when></div>
      <div class="vf-sound" data-sound></div>
      <div class="vf-ctrls">
        <button class="vf-btn" data-cam aria-label="Camera on or off"><span>📷</span><small>Camera</small></button>
        <button class="vf-rec" data-rec aria-label="Record"><i></i></button>
        <div class="vf-btn vf-spacer" aria-hidden="true"></div>
      </div>
      <div class="vf-fresh" data-fresh></div>
    </div>

  </div>`;

  const $ = s => root.querySelector(s);
  const video = $("video"), ring = $(".vf-ring"), tgtEl = $(".vf-target"), hint = $(".vf-hint b"), hintSub = $(".vf-hint span");
  const sky = $(".vf-sky"), ctx = sky.getContext("2d");
  let user = loc ? { lat: loc.lat, lon: loc.lon } : null;
  let heading = null, smoothed = null, pitch = null, tilted = false, compass = "pending";
  let cam = null, mic = null, recorder = null, chunks = [], recStart = 0;
  let raf = 0, timer = 0, geoWatch = null, wake = null, alive = true;

  // ---------- sensors
  const orientEvent = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
  function onOrientation(e) {
    const a = (typeof e.alpha === "number" ? e.alpha : 0) * RAD;
    const b = (typeof e.beta === "number" ? e.beta : 90) * RAD;
    const g = (typeof e.gamma === "number" ? e.gamma : 0) * RAD;
    // Direction the back camera points, in world east/north/up (device -Z rotated by alpha, beta, gamma).
    const east = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
    const north = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
    const up = -Math.cos(b) * Math.cos(g);
    pitch = Math.asin(Math.max(-1, Math.min(1, up))) / RAD;  // 0 = horizon, + = above
    tilted = Math.abs(e.gamma || 0) > 60 || pitch < -50;
    let h = null;
    if (typeof e.webkitCompassHeading === "number" && !Number.isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading; // iOS: true-ish heading of the back camera
    else if (typeof e.alpha === "number" && (e.absolute || orientEvent === "deviceorientation")) h = Math.atan2(east, north) / RAD;
    if (h == null || Number.isNaN(h)) return;
    compass = "live";
    h = ((h % 360) + 360) % 360;
    if (smoothed == null) smoothed = h;
    else if (!tilted) {
      const d = wrap180(h - smoothed);
      if (Math.abs(d) >= 0.2) smoothed = (((smoothed + d * (Math.abs(d) > 10 ? 0.6 : 0.35)) % 360) + 360) % 360;
    }
    heading = smoothed;
  }

  // The Viewfinder button already asked for compass access during the tap (iOS requires a tap).
  // We just listen; if nothing arrives, offer a button to ask again.
  async function start() {
    if (typeof DeviceOrientationEvent === "undefined") compass = "none";
    else window.addEventListener(orientEvent, onOrientation, { passive: true });
    setTimeout(() => {
      if (compass !== "pending" || !alive) return;
      if (typeof DeviceOrientationEvent?.requestPermission === "function") $("[data-perm]").style.display = "block";
      else compass = "none"; // laptops never send readings
    }, 2500);
    if (navigator.geolocation) {
      geoWatch = navigator.geolocation.watchPosition(p => { user = { lat: p.coords.latitude, lon: p.coords.longitude }; }, () => {}, { enableHighAccuracy: true, maximumAge: 15000 });
    }
    try { wake = await navigator.wakeLock?.request("screen"); } catch { /* unsupported */ }
    camOn();
    raf = requestAnimationFrame(frame);
  }

  async function askCompass() {
    try {
      const r = await DeviceOrientationEvent.requestPermission();
      $("[data-perm]").style.display = "none";
      if (r !== "granted") compass = "none";
    } catch { compass = "none"; }
  }

  // ---------- camera & recording
  async function camOn() {
    if (cam) return true;
    try {
      cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
      video.srcObject = cam;
      $("[data-cam]").classList.add("on");
      $("[data-cam] small").textContent = "Camera";
      root.querySelector(".vf").classList.add("cam");
      return true;
    } catch {
      $("[data-cam] small").textContent = "Sky guide";
      return false; // works fine without the camera: the drawn horizon and compass guide you
    }
  }
  function camOff() {
    if (recorder) stopRec();
    cam?.getTracks().forEach(t => t.stop());
    cam = null;
    video.srcObject = null;
    $("[data-cam]").classList.remove("on");
    $("[data-cam] small").textContent = "Sky guide";
    root.querySelector(".vf").classList.remove("cam");
  }
  const mime = () => ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"].find(t => window.MediaRecorder?.isTypeSupported?.(t)) || "";
  async function startRec() {
    if (!window.MediaRecorder) return flash("Recording isn't supported here");
    if (!(await camOn())) return flash("Allow the camera to record");
    try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); } catch { mic = null; }
    // Clean camera footage; the stats stay live on screen while filming.
    const stream = new MediaStream([...cam.getVideoTracks(), ...(mic ? mic.getAudioTracks() : [])]);
    const type = mime();
    recorder = new MediaRecorder(stream, type ? { mimeType: type, videoBitsPerSecond: 8_000_000 } : undefined);
    chunks = [];
    recorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
    recorder.onstop = () => finishRec(recorder?.mimeType || type || "video/mp4");
    recorder.start(1000);
    recStart = Date.now();
    $("[data-rec]").classList.add("on");
    $("[data-rectime]").style.display = "block";
  }
  function stopRec() {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    $("[data-rec]")?.classList.remove("on");
    const rt = $("[data-rectime]");
    if (rt) rt.style.display = "none";
  }
  function finishRec(type) {
    mic?.getTracks().forEach(t => t.stop());
    mic = null;
    recorder = null;
    if (!chunks.length) return;
    const ext = type.includes("mp4") ? "mp4" : "webm";
    const file = new File(chunks, `${(title || "launch").replace(/[^\w-]+/g, "-")}.${ext}`, { type: type.split(";")[0] });
    chunks = [];
    const url = URL.createObjectURL(file);
    const canShare = navigator.canShare?.({ files: [file] });
    const wrap = document.createElement("div");
    wrap.className = alive ? "vf-sheet" : "sheet-bg";
    wrap.innerHTML = `<div class="sheet"><h3>Your launch video</h3><video src="${url}" controls playsinline></video>
      <div class="btns">${canShare ? `<button class="btn primary" data-save>Save or share</button>` : `<a class="btn primary" href="${url}" download="${file.name}">Download</a>`}<button class="btn" data-close>Done</button></div></div>`;
    (alive ? root.querySelector(".vf") : document.body).appendChild(wrap);
    wrap.addEventListener("click", async e => {
      if (e.target.closest("[data-save]")) { try { await navigator.share({ files: [file], title }); } catch { /* cancelled */ } }
      else if (e.target.closest("[data-close]") || e.target === wrap) { URL.revokeObjectURL(url); wrap.remove(); }
    });
  }

  function flash(msg) {
    hintSub.textContent = msg;
  }

  // ---------- drawing
  function target(now) {
    if (!user) return null;
    const t = (now - liftoff) / 1000;
    if (t <= 0 || az == null) return { az: bearing(user.lat, user.lon, pad.lat, pad.lon), elev: 0, label: t > 0 ? "Launch site" : "Pad" };
    const sp = skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ascentAt(Math.min(t, 150)));
    return { az: sp.az, elev: sp.elev, label: t > 150 ? "Last seen" : "Rocket" };
  }

  // Focal length in screen pixels for what the camera actually shows. The video fills the
  // screen with object-fit: cover, so we work out how much of the frame is cropped away.
  function focalPx(W, H) {
    const vw = video.videoWidth || 1080, vh = video.videoHeight || 1920; // default: 16:9 held upright
    const tanPerVideoPx = Math.tan((SENSOR_LONG_FOV / 2) * RAD) / (Math.max(vw, vh) / 2);
    const scale = Math.max(W / vw, H / vh);          // video px -> screen px
    return scale / tanPerVideoPx;                     // screen px per unit tan(angle)
  }

  // Screen position for a sky direction, like a camera lens sees it (so it stays pinned to the sky).
  function project(azDeg, elevDeg, W, H) {
    const f = focalPx(W, H);
    const cx = W / 2, cy = H * 0.44;
    const dx = wrap180(azDeg - (heading ?? azDeg));
    const dy = elevDeg - (pitch ?? elevDeg);
    const behind = Math.abs(dx) >= 80 || Math.abs(dy) >= 80;
    const x = behind ? cx + Math.sign(dx || 1) * W * 4 : cx + f * Math.tan(dx * RAD);
    const y = behind ? cy - Math.sign(dy) * H * 4 : cy - f * Math.tan(dy * RAD) / Math.cos(dx * RAD);
    return { x, y, dx, dy };
  }

  // ---------- sky overlay: horizon, compass points and the predicted path
  function sizeSky(W, H) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (sky.width !== Math.round(W * dpr) || sky.height !== Math.round(H * dpr)) {
      sky.width = Math.round(W * dpr); sky.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function clearSky() { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, sky.width, sky.height); }

  function drawSky(W, H, now) {
    sizeSky(W, H);
    ctx.clearRect(0, 0, W, H);
    const h0 = heading ?? 0;

    // Horizon line (and, with the camera off, a dark ground below it).
    const hz = [];
    for (let a = -76; a <= 76; a += 2) hz.push(project(h0 + a, 0, W, H));
    ctx.beginPath();
    hz.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    if (!cam) {
      ctx.save();
      ctx.lineTo(W * 3, H * 4); ctx.lineTo(-W * 2, H * 4); ctx.closePath();
      ctx.fillStyle = "rgba(20, 26, 38, 0.85)";
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      hz.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    }
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Compass ticks along the horizon.
    ctx.font = "700 12px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    const start = Math.ceil((h0 - 76) / 10) * 10;
    for (let a = start; a <= h0 + 76; a += 10) {
      const p = project(a, 0, W, H);
      const deg = ((a % 360) + 360) % 360;
      const major = deg % 45 === 0;
      ctx.strokeStyle = major ? "rgba(255,255,255,0.8)" : "rgba(255,255,255,0.35)";
      ctx.beginPath(); ctx.moveTo(p.x, p.y - (major ? 9 : 5)); ctx.lineTo(p.x, p.y + (major ? 9 : 5)); ctx.stroke();
      if (major) {
        ctx.fillStyle = deg === 0 ? "#ff8a8a" : "rgba(255,255,255,0.85)";
        ctx.fillText(compassWord(deg), p.x, p.y + 24);
      }
    }

    // Predicted path from the pad, as a dashed curve with minute marks.
    if (!user || !paid) return;
    const tNow = (now - liftoff) / 1000;
    if (az == null || tNow > PATH_END) return;
    ctx.setLineDash([3, 7]);
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255,189,61,0.9)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    let pen = false;
    const marks = [];
    for (let t = Math.max(0, Math.floor(tNow)); t <= PATH_END; t += 3) {
      const sp = skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ascentAt(t));
      const q = project(sp.az, sp.elev, W, H);
      if (Math.abs(q.dx) >= 80 || Math.abs(q.dy) >= 80) { pen = false; continue; }
      pen ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y);
      pen = true;
      if (t % 60 === 0 && t > 0) marks.push({ q, t });
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,189,61,0.95)";
    ctx.font = "700 11px system-ui, -apple-system, sans-serif";
    for (const { q, t } of marks) {
      ctx.beginPath(); ctx.arc(q.x, q.y, 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillText(`+${t / 60} min`, q.x, q.y - 9);
    }
  }

  // One line of flight data (estimated), or distance to the pad before liftoff.
  function telemetryText(now) {
    const t = (now - liftoff) / 1000;
    if (!user) return "";
    if (t < 0 || !isFirm) {
      const km = distanceKm(user.lat, user.lon, pad.lat, pad.lon);
      const b = bearing(user.lat, user.lon, pad.lat, pad.lon);
      return `Pad ${fmtMi(km)} mi ${compassWord(b)} (${Math.round(b)}°)`;
    }
    if (t > PATH_END + 60) return "Beyond tracking range";
    const f = flightAt(Math.min(t, PATH_END));
    const sp = skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ascentAt(Math.min(t, PATH_END)));
    const rangeKm = Math.hypot(distanceKm(user.lat, user.lon, sp.lat, sp.lon), f.altKm);
    return `Alt ${fmtAlt(f.altKm)} · ${Math.round(f.mph / 10) * 10 > 0 ? (Math.round(f.mph / 10) * 10).toLocaleString() : 0} mph · ${fmtMi(rangeKm)} mi from you · est.`;
  }

  // Seconds after liftoff when the rocket climbs clear of the horizon from here.
  let riseCache = { key: "", t: null };
  function riseAfter() {
    if (!user) return null;
    const key = `${user.lat.toFixed(3)},${user.lon.toFixed(3)}`;
    if (riseCache.key === key) return riseCache.t;
    let t = null;
    for (let s = 0; s <= PATH_END; s += 2) {
      if (skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ascentAt(s)).elev > 1.5) { t = s; break; }
    }
    riseCache = { key, t };
    return t;
  }

  function frame() {
    if (!alive) return;
    const now = Date.now();
    const W = innerWidth, H = innerHeight;
    const tgt = target(now);

    if (!tgt) {
      hint.textContent = "Finding your location…";
      hint.className = "";
    } else if (compass !== "live") {
      tgtEl.style.display = "none";
      clearSky();
      hint.className = "";
      hint.textContent = compass === "none" ? `Face ${compassWord(tgt.az)} (${Math.round(tgt.az)}°)` : `Face ${compassWord(tgt.az)}`;
      hintSub.textContent = compass === "none" ? "Compass is off" : "";
    } else {
      // Target marker, clamped to the screen edge with an arrow when it's off-screen.
      const p = project(tgt.az, tgt.elev, W, H);
      const m = 34;
      const off = p.x < m || p.x > W - m || p.y < 120 || p.y > H - 220;
      const x = Math.min(W - m, Math.max(m, p.x)), y = Math.min(H - 220, Math.max(120, p.y));
      tgtEl.style.display = "block";
      tgtEl.style.transform = `translate(${x}px, ${y}px)`;
      tgtEl.classList.toggle("edge", off);
      tgtEl.querySelector(".lbl").textContent = tgt.label;
      tgtEl.querySelector(".arrow").style.transform = `rotate(${Math.atan2(p.y - y, p.x - x) * 180 / Math.PI}deg) translateX(14px)`;

      drawSky(W, H, now);

      const lock = Math.abs(p.dx) < 4 && Math.abs(p.dy) < 5;
      ring.classList.toggle("lock", lock);
      hint.className = lock ? "lock" : "";
      if (tilted) { hint.textContent = "Hold your phone upright"; hintSub.textContent = ""; }
      else if (lock) { hint.textContent = `On the ${tgt.label.toLowerCase()}`; hintSub.textContent = liftoff > now ? "Set up facing here for liftoff" : "Keep following the marker"; }
      else if (Math.abs(p.dx) >= 4) { hint.textContent = `Turn ${p.dx > 0 ? "right" : "left"} ${Math.round(Math.abs(p.dx))}°`; hintSub.textContent = ""; }
      else { hint.textContent = `Tilt ${p.dy > 0 ? "up" : "down"} ${Math.round(Math.abs(p.dy))}°`; hintSub.textContent = ""; }
    }
    raf = requestAnimationFrame(frame);
  }

  function tick() {
    const now = Date.now();
    const sec = (liftoff - now) / 1000;
    const st = liveStatus(L);
    const cd = $("[data-cd]");
    cd.textContent = st.label === "Scrubbed" ? "Scrubbed" : isFirm ? clock(sec) : "Time TBD";
    cd.className = `vf-cd mono ${!isFirm || st.label === "Scrubbed" ? "soft" : st.tone === "hold" ? "held" : ""}`;
    const end = L.windowEnd && new Date(L.windowEnd).getTime();
    $("[data-when]").textContent = isFirm
      ? `Liftoff ${hm(liftoff)}${end && end - liftoff > 60000 ? ` · could slip until ${hm(end)}` : ""}`
      : "";
    if (user) {
      const delay = Math.round((distanceKm(user.lat, user.lon, pad.lat, pad.lon) * 1000) / 343);
      const rise = riseAfter();
      const sEl = $("[data-sound]");
      const parts = [];
      if (sec > 0) {
        if (rise == null) parts.push("May stay below your horizon: watch for a glow");
        else if (rise > 4) parts.push(`Clears your horizon ~${rise}s after liftoff`);
        else parts.push("In view from liftoff");
        if (delay <= 1800) parts.push(`sound ${Math.floor(delay / 60)}:${p2(delay % 60)} later`);
      } else if (delay <= 1800 && -sec < delay) parts.push(`Sound arrives in ${Math.ceil(delay + sec)}s`);
      else if (rise != null && -sec < rise) parts.push(`Should appear in ${Math.ceil(rise + sec)}s`);
      sEl.textContent = parts.join(" · ");
    }
    $("[data-fresh]").textContent = freshness(checkedAt, liveOk);
    const tele = $("[data-tele]");
    if (tele) tele.textContent = telemetryText(now);
    if (recorder) {
      const r = Math.floor((now - recStart) / 1000);
      $("[data-rectime]").textContent = `● ${Math.floor(r / 60)}:${p2(r % 60)}`;
    }
  }

  // ---------- live status
  function renderStatus() {
    const st = liveStatus(L);
    // The master word (NOMINAL / WATCH / HOLD …) from the Monitor; a personal delay note beats it.
    const nom = nominal || computeNominal(L, { checkedAt });
    const s = $("[data-status]");
    const personal = st.shiftMin !== 0 || st.label === "Scrubbed";
    const tone = personal ? st.tone : { ok: "go", done: "go", warn: "wait", bad: "hold" }[nom.level] || "wait";
    s.className = `vf-status ${tone}`;
    s.querySelector("span").textContent = personal ? st.label : `${nom.word}${nom.level === "ok" ? "" : ` · ${nom.line}`}`;
    const alert = $("[data-alert]");
    const show = st.tone === "hold" || st.tone === "bad" || st.shiftMin !== 0;
    alert.className = `vf-alert ${show ? "show " + st.tone : ""}`;
    alert.querySelector("b").textContent = st.label;
    alert.querySelector("span").textContent = st.detail;
    const v = L.videos?.[0]?.url;
    const a = $("[data-stream]");
    a.style.display = v ? "" : "none";
    if (v) { a.href = v; a.classList.toggle("live", !!L.webcastLive); a.textContent = L.webcastLive ? "● Live stream" : "▶ Stream"; }
    if (lastKey && lastKey !== st.key) navigator.vibrate?.([180, 90, 180]); // buzz when the news changes
    lastKey = st.key;
  }
  const stopLive = watchLaunch(launch, d => {
    if (!alive) return;
    liveOk = d.ok;
    if (d.ok) {
      L = { ...L, ...d.launch };
      liftoff = new Date(L.net).getTime();
      isFirm = firmOf(L);
      checkedAt = d.checkedAt;
      nominal = d.nominal || null;
      onLive?.(d.launch);
    }
    renderStatus();
  });
  renderStatus();

  // ---------- events
  root.onclick = e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-back")) { if (recorder) stopRec(); else onBack(); }
    else if (b.hasAttribute("data-perm")) askCompass();
    else if (b.hasAttribute("data-unlock")) onUnlock?.("viewfinder");
    else if (b.hasAttribute("data-cam")) cam ? camOff() : camOn();
    else if (b.hasAttribute("data-rec")) recorder ? stopRec() : startRec();
  };
  const onVis = async () => {
    if (document.hidden || !alive || !wake) return;
    try { wake = await navigator.wakeLock.request("screen"); } catch { /* ignore */ }
  };
  document.addEventListener("visibilitychange", onVis);
  tick();
  timer = setInterval(tick, 250);
  start();

  return function cleanup() {
    alive = false;
    stopLive();
    cancelAnimationFrame(raf);
    clearInterval(timer);
    window.removeEventListener(orientEvent, onOrientation);
    document.removeEventListener("visibilitychange", onVis);
    if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch);
    if (recorder && recorder.state !== "inactive") {
      const c = cam, m = mic;
      recorder.addEventListener("stop", () => { c?.getTracks().forEach(t => t.stop()); m?.getTracks().forEach(t => t.stop()); });
      recorder.stop();
    } else {
      cam?.getTracks().forEach(t => t.stop());
      mic?.getTracks().forEach(t => t.stop());
    }
    wake?.release?.().catch?.(() => {});
    root.onclick = null;
  };
}
