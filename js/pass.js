// Launch Pass on the phone: one token in local storage, checked with the worker now and then.
// If payments aren't set up on the worker, everything is unlocked (hasPass() is true).
import { FEED_URL } from "./feed.js";

const KEY = "lb_pass";            // { token, email, at, checkedAt }
const CFG = "lb_pay_cfg";         // { enabled, price, restoreByEmail, at }
const api = p => `${FEED_URL}${p.replace(/^\//, "")}`;

function read(k, d = null) { try { return JSON.parse(localStorage.getItem(k) || "null") ?? d; } catch { return d; } }
function write(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } }

async function post(path, body) {
  const res = await fetch(api(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
}

export const payConfig = () => read(CFG, { enabled: false, price: "$4.99", restoreByEmail: false });
export const passToken = () => read(KEY)?.token || null;
export const passEmail = () => read(KEY)?.email || null;
export const hasPass = () => !payConfig().enabled || Boolean(passToken());

// Refresh the price/enabled flag (daily) and re-check the pass (weekly). Offline: keep what we have.
export async function refreshPass() {
  const cfg = read(CFG);
  if (!cfg || Date.now() - cfg.at > 24 * 3600 * 1000) {
    try {
      const c = await (await fetch(api("/pay/config"), { cache: "no-store" })).json();
      write(CFG, { ...c, at: Date.now() });
    } catch { /* offline */ }
  }
  const p = read(KEY);
  if (p?.token && Date.now() - (p.checkedAt || 0) > 7 * 24 * 3600 * 1000) {
    try {
      const r = await post("/pay/verify", { token: p.token });
      if (r.valid === false) write(KEY, null);          // refunded or tampered
      else if (r.valid) write(KEY, { ...p, checkedAt: Date.now() });
    } catch { /* offline: keep it */ }
  }
}

// Coming back from Stripe (?paid=cs_...) or from a restore email (?restore=...).
// Returns a message for the user, or null if this wasn't a return trip.
export async function handleReturn() {
  const q = new URLSearchParams(location.search);
  const paid = q.get("paid"), restore = q.get("restore");
  if (!paid && !restore) return null;
  history.replaceState(null, "", location.pathname + location.hash);
  try {
    const r = paid
      ? await (await fetch(api(`/pay/claim?session=${encodeURIComponent(paid)}`), { cache: "no-store" })).json()
      : await post("/pay/redeem", { token: restore });
    if (r.ok && r.token) {
      write(KEY, { token: r.token, email: r.email, at: Date.now(), checkedAt: Date.now() });
      return { ok: true, text: paid ? "Launch Pass is on. Enjoy the launch! 🚀" : "Launch Pass restored on this phone ✓" };
    }
    return { ok: false, text: r.error || "We couldn't confirm that yet. Try Restore in a minute." };
  } catch {
    return { ok: false, text: "No connection. Your purchase is safe: use Restore when you're back online." };
  }
}

export async function startCheckout(email) {
  const r = await post("/pay/checkout", email ? { email } : {});
  if (r.url) location.href = r.url;
  else throw new Error(r.error || "Checkout isn't available right now");
}

export const requestRestore = email => post("/pay/restore", { email });
