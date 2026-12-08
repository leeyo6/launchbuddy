// Push alerts for one launch: delays, earlier times, holds, scrubs, T-30 and T-5.
// iPhone: push only exists once the app is on the Home Screen (iOS 16.4+), so we guide them there.
import { FEED_URL } from "./feed.js";
import { passToken } from "./pass.js";

const KEY = "lb_alerts"; // launch ids this phone is subscribed to
const ua = navigator.userAgent;
export const isIOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
export const canPush = () => "PushManager" in window && "Notification" in window && "serviceWorker" in navigator;
export const iosBrowser = /CriOS/.test(ua) ? "chrome" : /FxiOS/.test(ua) ? "firefox" : /EdgiOS/.test(ua) ? "edge" : "safari";
// Old iPhones (iOS 15 and earlier) can't get web push even from the Home Screen.
export const iosTooOld = () => {
  const m = ua.match(/OS (\d+)_(\d+)/);
  return isIOS && m && (Number(m[1]) < 16 || (Number(m[1]) === 16 && Number(m[2]) < 4));
};

function ids() { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; } }
function save(list) { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-30))); } catch { /* full */ } }
export const alertsOn = id => ids().includes(id);

// What the phone can do: "push" | "install" (iPhone, needs Home Screen) | "none" (calendar only)
export function pushMode() {
  if (canPush()) return "push";
  if (isIOS && !installed() && !iosTooOld()) return "install";
  return "none";
}

async function post(path, body) {
  const res = await fetch(`${FEED_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.ok === false) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

let cfg = null;
async function pushConfig() {
  if (cfg) return cfg;
  cfg = await (await fetch(`${FEED_URL}push/config`, { cache: "no-store" })).json();
  return cfg;
}
const keyBytes = b64 => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4)), c => c.charCodeAt(0));

async function subscription() {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const c = await pushConfig();
    if (!c.enabled || !c.publicKey) throw new Error("Alerts aren't switched on yet");
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(c.publicKey) });
  }
  return sub;
}

// Must be called from a tap (browsers only allow the permission prompt then).
export async function enableAlerts(launchId) {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error(perm === "denied" ? "Notifications are blocked for LaunchBuddy in Settings" : "Notifications weren't allowed");
  const sub = await subscription();
  const first = ids().length === 0;
  await post("push/subscribe", {
    launchId, subscription: sub.toJSON(), pass: passToken(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, test: first,
  });
  save([...ids().filter(x => x !== launchId), launchId]);
}

export async function disableAlerts(launchId) {
  save(ids().filter(x => x !== launchId));
  try {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) await post("push/unsubscribe", { endpoint: sub.endpoint, launchId });
  } catch { /* offline: the server drops it after the launch anyway */ }
}
