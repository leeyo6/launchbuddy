// Viewfinder: points you at the pad (then at the rocket after liftoff),
// with countdown, sound-arrival clock, and a video recorder.
import { distanceKm, kmToMi, bearing, wrap180, skyPosition, ASCENT, compassWord } from "./geo.js";

const CHEV_L = `<svg viewBox="0 0 24 24"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>`;
const CHEV_R = `<svg viewBox="0 0 24 24"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>`;

function fmtSigned(sec) {
  const s = Math.round(sec), a = Math.abs(s);
  const d = Math.floor(a / 86400), h = Math.floor((a % 86400) / 3600), m = Math.floor((a % 3600) / 60), x = a % 60;
  const sign = s > 0 ? "T−" : "T+";
  if (d > 0) return `${sign}${d}d ${h}h`;
  if (h > 0) return `${sign}${h}h ${String(m).padStart(2, "0")}m`;
  return `${sign}${m}:${String(x).padStart(2, "0")}`;
}

// Where along the ascent the rocket is t seconds after liftoff (linear between waypoints).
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

export function mountViewer(root, launch, { loc, onBack, isFirm }) {
  const pad = launch.pad;
  const az = launch.trajectory?.azimuthDeg ?? null;
  const liftoff = new Date(launch.net).getTime();

  root.innerHTML = `
  <div class="viewer">
    <video playsinline muted autoplay></video>
    <div class="v-hud">
      <div class="v-card">
        <div class="v-head">
          <button class="icon-btn" data-back aria-label="Back">←</button>
          <span class="t">${escapeHtml(launch.mission || launch.name)}</span>
          <span class="badge" data-compass>STANDBY</span>
        </div>
        <div class="v-grid">
          <div class="kv"><span>Pad:</span><span class="val mono" data-padbrg>--</span></div>
          <div class="kv"><span>Heading:</span><span class="val mono" data-heading>--</span></div>
          <div class="kv"><span>Range:</span><span class="val mono" data-range>--</span></div>
          <div class="kv"><span>T+90 high:</span><span class="val mono" data-t90>--</span></div>
        </div>
        <div class="v-track"><div class="center"></div><div class="v-dot d0"></div><div class="v-dot d30"></div><div class="v-dot d90"></div></div>
        <div class="v-legend"><span>● Liftoff</span><span>● T+30s</span><span>● T+90s</span></div>
      </div>

      <div class="v-reticle">
        <div class="v-stage">
          <div class="chev l">${CHEV_L}${CHEV_L}</div>
          <div class="v-cross"><i></i></div>
          <div class="chev r">${CHEV_R}${CHEV_R}</div>
        </div>
        <div class="v-status"></div>
        <div class="v-elev"></div>
      </div>

      <div>
        <div class="v-prompt"><span>Liftoff in under a minute. Turn on the camera?</span><button class="btn small primary" data-prompt-on>Yes</button><button class="btn small" data-prompt-x>✕</button></div>
        <div class="v-card">
          <div class="v-bottom">
            <div><div class="v-label">Liftoff</div><div class="v-big mono ${isFirm ? "" : "soft"}" data-clock>--</div><div class="v-sub" data-clock-sub></div></div>
            <div><div class="v-label">Sound arrives</div><div class="v-big mono" data-sound>--</div><div class="v-sub" data-sound-sub></div></div>
          </div>
        </div>
      </div>
    </div>
    <div class="v-fabs">
      <button class="fab cam" data-cam aria-label="Camera">📷</button>
      <button class="fab rec" data-rec aria-label="Record video"><i></i></button>
    </div>
    <div class="rec-time mono" data-rectime>● 0:00</div>
    <div class="v-start">
      <div style="font-size:44px">🔭</div>
      <h2>Point your phone at the launch</h2>
      <p>Hold your phone upright and turn until the circle turns green. After liftoff it follows the rocket's path. It needs your compass and location; turn the camera on to record.</p>
      <button class="btn primary" data-start style="padding:14px 28px">Start viewfinder</button>
      <button class="btn ghost" data-back>Back</button>
    </div>
  </div>`;

  const el = sel => root.querySelector(sel);
  const video = el("video");
  let user = loc ? { lat: loc.lat, lon: loc.lon } : null;
  let heading = null, smoothed = null, pitch = null, tilted = false;
  let camStream = null, recorder = null, recChunks = [], recStart = 0, audioStream = null;
  let raf = 0, clockTimer = 0, geoWatch = null, wakeLock = null, prompted = false, alive = true;

  // ---------- sensors
  function onOrientation(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === "number" && !Number.isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading;
    else if (e.absolute && typeof e.alpha === "number") h = (360 - e.alpha) % 360;
    else if (typeof e.alpha === "number" && orientEvent === "deviceorientation") h = (360 - e.alpha) % 360;
    const beta = typeof e.beta === "number" ? e.beta : 90;
    const gamma = typeof e.gamma === "number" ? e.gamma : 0;
    pitch = beta - 90; // 0 = pointing at the horizon when held upright
    tilted = Math.abs(gamma) > 45 || beta < 20;
    if (h == null || Number.isNaN(h)) return;
    h = ((h % 360) + 360) % 360;
    if (smoothed == null) smoothed = h;
    else if (!tilted) {
      const diff = wrap180(h - smoothed);
      if (Math.abs(diff) >= 0.6) smoothed = (((smoothed + diff * (Math.abs(diff) > 15 ? 0.45 : 0.22)) % 360) + 360) % 360;
    }
    heading = smoothed;
  }
  const orientEvent = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";

  function setBadge(txt, live) {
    const b = el("[data-compass]");
    b.textContent = txt;
    b.className = "badge" + (live ? " live" : "");
  }

  async function start() {
    el(".v-start").style.display = "none";
    try {
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== "granted") { setBadge("NO COMPASS", false); }
        else { window.addEventListener(orientEvent, onOrientation, { passive: true }); setBadge("LIVE", true); }
      } else if (typeof DeviceOrientationEvent !== "undefined") {
        window.addEventListener(orientEvent, onOrientation, { passive: true });
        setBadge("LIVE", true);
      } else setBadge("NO COMPASS", false);
    } catch { setBadge("NO COMPASS", false); }

    if (navigator.geolocation) {
      geoWatch = navigator.geolocation.watchPosition(
        p => { user = { lat: p.coords.latitude, lon: p.coords.longitude }; },
        () => { if (!user) el(".v-status").textContent = "SET YOUR LOCATION"; },
        { enableHighAccuracy: true, maximumAge: 15000, timeout: 15000 }
      );
    }
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* not supported */ }
    raf = requestAnimationFrame(frame);
  }

  // ---------- camera & recording
  async function camOn() {
    if (camStream) return true;
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
        audio: false,
      });
      video.srcObject = camStream;
      el("[data-cam]").classList.add("on");
      return true;
    } catch {
      toastIn(root, "Camera blocked. Allow it in your browser settings.");
      return false;
    }
  }
  function camOff() {
    if (recorder) stopRec();
    camStream?.getTracks().forEach(t => t.stop());
    camStream = null;
    video.srcObject = null;
    el("[data-cam]").classList.remove("on");
  }

  function pickMime() {
    const types = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
    return types.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || "";
  }

  async function startRec() {
    if (!window.MediaRecorder) { toastIn(root, "Recording isn't supported in this browser."); return; }
    if (!(await camOn())) return;
    try { audioStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); }
    catch { audioStream = null; } // record without sound
    const mixed = new MediaStream([...camStream.getVideoTracks(), ...(audioStream ? audioStream.getAudioTracks() : [])]);
    const mimeType = pickMime();
    recorder = new MediaRecorder(mixed, mimeType ? { mimeType, videoBitsPerSecond: 8_000_000 } : undefined);
    recChunks = [];
    recorder.ondataavailable = e => { if (e.data?.size) recChunks.push(e.data); };
    recorder.onstop = () => finishRec(recorder.mimeType || mimeType || "video/mp4");
    recorder.start(1000);
    recStart = Date.now();
    el("[data-rec]").classList.add("on");
    el("[data-rectime]").style.display = "block";
  }
  function stopRec() {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    el("[data-rec]").classList.remove("on");
    el("[data-rectime]").style.display = "none";
  }
  function finishRec(type) {
    audioStream?.getTracks().forEach(t => t.stop());
    audioStream = null;
    recorder = null;
    if (!recChunks.length) return;
    const ext = type.includes("mp4") ? "mp4" : "webm";
    const name = `${(launch.mission || "launch").replace(/[^\w-]+/g, "-")}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.${ext}`;
    const file = new File(recChunks, name, { type: type.split(";")[0] });
    recChunks = [];
    showSaveSheet(file);
  }
  function showSaveSheet(file) {
    const wrap = document.createElement("div");
    wrap.className = "sheet-backdrop";
    const url = URL.createObjectURL(file);
    const canShare = navigator.canShare?.({ files: [file] });
    wrap.innerHTML = `<div class="sheet"><h3>Your launch video</h3>
      <video src="${url}" controls playsinline style="width:100%;border-radius:10px;max-height:40vh;background:#000"></video>
      <div class="actions">
        ${canShare ? `<button class="btn primary" data-share-vid>Save or share</button>` : `<a class="btn primary" href="${url}" download="${file.name}">Download video</a>`}
        <button class="btn" data-close style="grid-column:1/-1">Close</button>
      </div></div>`;
    // If the viewer was closed mid-recording, still offer the video on whatever screen is showing.
    (alive && root.querySelector(".viewer")) ? root.querySelector(".viewer").appendChild(wrap) : document.body.appendChild(wrap);
    wrap.addEventListener("click", async e => {
      if (e.target.closest("[data-share-vid]")) {
        try { await navigator.share({ files: [file], title: launch.mission || launch.name }); } catch { /* cancelled */ }
      } else if (e.target.closest("[data-close]") || e.target === wrap) {
        URL.revokeObjectURL(url);
        wrap.remove();
      }
    });
  }

  // ---------- drawing
  function target(now) {
    if (!user) return null;
    const t = (now - liftoff) / 1000;
    if (t <= 0 || az == null) {
      return { az: bearing(user.lat, user.lon, pad.lat, pad.lon), elev: 0, label: "PAD" };
    }
    const sp = skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ascentAt(Math.min(t, 150)));
    return { az: sp.az, elev: sp.elev, label: t > 150 ? "LAST PATH" : "ROCKET" };
  }

  function frame() {
    if (!alive) return;
    const now = Date.now();
    if (user) {
      const km = distanceKm(user.lat, user.lon, pad.lat, pad.lon);
      const padBrg = bearing(user.lat, user.lon, pad.lat, pad.lon);
      el("[data-padbrg]").textContent = `${compassWord(padBrg)} ${Math.round(padBrg)}°`;
      el("[data-range]").textContent = `${kmToMi(km) < 10 ? kmToMi(km).toFixed(1) : Math.round(kmToMi(km))} mi`;
      if (az != null) {
        const arc = [0, 30, 90].map(t => skyPosition(user.lat, user.lon, pad.lat, pad.lon, az, ASCENT.find(w => w.t === t)));
        el("[data-t90]").textContent = `${Math.max(0, Math.round(arc[2].elev))}° up`;
        const ref = heading ?? padBrg;
        ["d0", "d30", "d90"].forEach((c, i) => {
          const dot = el(`.v-dot.${c}`);
          const rel = Math.max(-30, Math.min(30, wrap180(arc[i].az - ref)));
          dot.style.left = `${50 + (rel / 30) * 45}%`;
          dot.style.display = "block";
        });
      }
    }

    const tgt = target(now);
    const status = el(".v-status"), elevEl = el(".v-elev"), cross = el(".v-cross");
    const L = el(".chev.l"), R = el(".chev.r");
    if (heading != null) el("[data-heading]").textContent = `${compassWord(heading)} ${Math.round(heading)}°`;
    if (tgt && heading != null) {
      const diff = wrap180(tgt.az - heading);
      const onTarget = Math.abs(diff) < 5;
      cross.classList.toggle("locked", onTarget);
      L.style.display = !onTarget && diff < 0 ? "flex" : "none";
      R.style.display = !onTarget && diff > 0 ? "flex" : "none";
      status.style.display = "block";
      status.style.color = onTarget ? "#00e676" : "#fff";
      status.textContent = tilted ? "HOLD PHONE UPRIGHT" : onTarget ? `ON ${tgt.label}` : `${Math.abs(Math.round(diff))}° ${diff > 0 ? "RIGHT" : "LEFT"}`;
      if (pitch != null && !tilted) {
        const up = tgt.elev - pitch;
        elevEl.style.display = "block";
        elevEl.textContent = Math.abs(up) < 4 ? "Height ✓" : up > 0 ? `▲ Tilt up ${Math.round(up)}°` : `▼ Tilt down ${Math.round(-up)}°`;
      } else elevEl.style.display = "none";
    } else if (tgt) {
      status.style.display = "block";
      const noCompass = el("[data-compass]").textContent === "NO COMPASS";
      status.textContent = noCompass
        ? `NO COMPASS: FACE ${compassWord(tgt.az)} (${Math.round(tgt.az)}°)`
        : "CALIBRATING: MOVE PHONE IN A FIGURE 8";
    } else {
      status.style.display = "block";
      status.textContent = "WAITING FOR LOCATION";
    }
    raf = requestAnimationFrame(frame);
  }

  function tickClock() {
    const now = Date.now();
    const secs = (liftoff - now) / 1000;
    el("[data-clock]").textContent = fmtSigned(secs);
    el("[data-clock-sub]").textContent = isFirm ? new Date(liftoff).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "Time not confirmed";
    if (user) {
      const delay = Math.round((distanceKm(user.lat, user.lon, pad.lat, pad.lon) * 1000) / 343);
      if (delay > 1800) {
        el("[data-sound]").textContent = "—";
        el("[data-sound-sub]").textContent = "Too far to hear";
      } else {
        const toSound = (liftoff + delay * 1000 - now) / 1000;
        el("[data-sound]").textContent = secs > 0 ? `+${Math.floor(delay / 60)}:${String(delay % 60).padStart(2, "0")}` : fmtSigned(toSound);
        el("[data-sound-sub]").textContent = secs > 0 ? "after liftoff" : new Date(liftoff + delay * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
      }
    }
    if (secs > 0 && secs <= 60 && !camStream && !prompted) {
      prompted = true;
      el(".v-prompt").style.display = "flex";
    }
    if (recorder) {
      const r = Math.floor((now - recStart) / 1000);
      el("[data-rectime]").textContent = `● ${Math.floor(r / 60)}:${String(r % 60).padStart(2, "0")}`;
    }
  }

  // ---------- events
  root.onclick = async e => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-back")) { if (recorder) stopRec(); else onBack(); }
    else if (b.hasAttribute("data-start")) start();
    else if (b.hasAttribute("data-cam")) camStream ? camOff() : camOn();
    else if (b.hasAttribute("data-rec")) recorder ? stopRec() : startRec();
    else if (b.hasAttribute("data-prompt-on")) { el(".v-prompt").style.display = "none"; camOn(); }
    else if (b.hasAttribute("data-prompt-x")) el(".v-prompt").style.display = "none";
  };
  // The browser drops the screen wake lock when the app is hidden; take it back on return.
  const onVis = async () => {
    if (document.hidden || !alive || !wakeLock) return;
    try { wakeLock = await navigator.wakeLock.request("screen"); } catch { /* ignore */ }
  };
  document.addEventListener("visibilitychange", onVis);

  tickClock();
  clockTimer = setInterval(tickClock, 250);

  return function cleanup() {
    alive = false;
    cancelAnimationFrame(raf);
    clearInterval(clockTimer);
    window.removeEventListener(orientEvent, onOrientation);
    document.removeEventListener("visibilitychange", onVis);
    if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch);
    if (recorder && recorder.state !== "inactive") {
      // Let the recorder flush, then release the camera and mic.
      const cam = camStream, mic = audioStream;
      recorder.addEventListener("stop", () => { cam?.getTracks().forEach(t => t.stop()); mic?.getTracks().forEach(t => t.stop()); });
      recorder.stop();
    } else {
      camStream?.getTracks().forEach(t => t.stop());
      audioStream?.getTracks().forEach(t => t.stop());
    }
    wakeLock?.release?.().catch?.(() => {});
    root.onclick = null;
  };
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toastIn(root, msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}
