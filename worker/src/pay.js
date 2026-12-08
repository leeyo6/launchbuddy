// Launch Pass: one-time purchase through Stripe Checkout (cards, Apple Pay, Google Pay).
// No accounts or passwords. The pass belongs to the email on the receipt:
//   buy    → Stripe → back to the app with ?paid=<session> → we confirm with Stripe → pass token on the phone
//   backup → Stripe's webhook records the pass too, in case the phone never came back
//   restore (new phone, years later) → type the email → we email a one-time link → pass token
// The paywall stays off until STRIPE_SECRET, STRIPE_PRICE_ID and PASS_SECRET are all set.
import { b64u } from "./webpush.js";

const te = new TextEncoder();
const APP = env => env.APP_URL || "https://leeyo6.github.io/launchbuddy/";
export const payEnabled = env => Boolean(env.STRIPE_SECRET && env.STRIPE_PRICE_ID && env.PASS_SECRET);
const cleanEmail = e => {
  const s = String(e || "").trim().toLowerCase();
  return /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(s) ? s : null;
};

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(data)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("");
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function signToken(payload, env) {
  const body = b64u.enc(te.encode(JSON.stringify(payload)));
  return `${body}.${b64u.enc(await hmac(env.PASS_SECRET, body))}`;
}
export async function readToken(token, env) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || !env.PASS_SECRET) return null;
  if (!safeEqual(sig, b64u.enc(await hmac(env.PASS_SECRET, body)))) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(b64u.dec(body)));
    if (p.x && Date.now() > p.x) return null;
    return p;
  } catch { return null; }
}

// Is this a real, current pass? (Checked against our records, so refunds can be revoked.)
export async function passFromToken(token, env, monitor) {
  const p = await readToken(token, env);
  if (!p || p.t !== "pass" || !p.e) return null;
  const rec = await monitor.getPass(p.e);
  return rec ? { email: p.e } : null;
}

async function stripe(env, method, path, form = null) {
  const res = await fetch(`${env.STRIPE_BASE || "https://api.stripe.com"}/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Stripe HTTP ${res.status}`);
  return data;
}

export function payConfig(env) {
  return { enabled: payEnabled(env), price: env.PASS_PRICE_LABEL || "$4.99", restoreByEmail: Boolean(env.RESEND_API_KEY && env.MAIL_FROM) };
}

export async function checkout(body, env) {
  const form = {
    mode: "payment",
    "line_items[0][price]": env.STRIPE_PRICE_ID,
    "line_items[0][quantity]": "1",
    success_url: `${APP(env)}?paid={CHECKOUT_SESSION_ID}`,
    cancel_url: APP(env),
    customer_creation: "always",
    allow_promotion_codes: "true",
    "metadata[product]": "launch_pass",
  };
  const email = cleanEmail(body?.email);
  if (email) form.customer_email = email;
  const s = await stripe(env, "POST", "/checkout/sessions", form);
  return { url: s.url };
}

// Record a paid session. Used by both the return trip and the webhook, so either one is enough.
async function recordSession(s, monitor) {
  if (s?.payment_status !== "paid" || s?.metadata?.product !== "launch_pass") return null;
  const email = cleanEmail(s.customer_details?.email || s.customer_email);
  if (!email) return null;
  await monitor.addPass(email, s.id);
  return email;
}

export async function claim(sessionId, env, monitor) {
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(String(sessionId || ""))) return { ok: false, error: "bad session" };
  const s = await stripe(env, "GET", `/checkout/sessions/${sessionId}`);
  const email = await recordSession(s, monitor);
  if (!email) return { ok: false, error: "not paid yet" };
  return { ok: true, email, token: await signToken({ t: "pass", e: email, i: Date.now() }, env) };
}

// Stripe-Signature: t=<ts>,v1=<hex hmac of "t.body">
export async function webhook(raw, sigHeader, env, monitor) {
  if (!env.STRIPE_WEBHOOK_SECRET) return { status: 400, body: { error: "webhook not configured" } };
  const parts = Object.fromEntries(String(sigHeader || "").split(",").map(kv => kv.split("=")).filter(x => x.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = String(sigHeader || "").split(",").filter(x => x.trim().startsWith("v1=")).map(x => x.trim().slice(3));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return { status: 400, body: { error: "stale signature" } };
  const expect = hex(await hmac(env.STRIPE_WEBHOOK_SECRET, `${t}.${raw}`));
  if (!sigs.some(s => safeEqual(s, expect))) return { status: 400, body: { error: "bad signature" } };
  const evt = JSON.parse(raw);
  if (evt.type === "checkout.session.completed" || evt.type === "checkout.session.async_payment_succeeded") {
    await recordSession(evt.data?.object, monitor);
  }
  return { status: 200, body: { received: true } };
}

// Always answers the same way, so nobody can use it to check who bought a pass.
export async function restore(body, env, monitor) {
  const email = cleanEmail(body?.email);
  const generic = { ok: true, message: "If that email has a Launch Pass, a sign-in link is on its way. Check spam too." };
  if (!email) return { ok: false, error: "Enter the email you used to buy." };
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return { ok: false, error: "Restore by email isn't set up yet." };
  if (!(await monitor.rateLimit(`restore:${email}`, 2 * 60 * 1000))) return generic;
  if (!(await monitor.getPass(email))) return generic;
  const link = `${APP(env)}?restore=${encodeURIComponent(await signToken({ t: "restore", e: email, x: Date.now() + 2 * 3600 * 1000 }, env))}`;
  await fetch(`${env.RESEND_BASE || "https://api.resend.com"}/emails`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [email],
      subject: "Your LaunchBuddy Launch Pass",
      html: `<p>Tap to turn your Launch Pass back on, on this phone:</p><p><a href="${link}" style="display:inline-block;padding:12px 18px;background:#2ee59d;color:#04130c;border-radius:10px;font-weight:700;text-decoration:none">Restore my Launch Pass</a></p><p style="color:#667">The link works for 2 hours. If you didn't ask for this, ignore it.</p>`,
      text: `Restore your LaunchBuddy Launch Pass (link works for 2 hours): ${link}`,
    }),
  }).catch(() => {});
  return generic;
}

export async function redeem(token, env, monitor) {
  const p = await readToken(token, env);
  if (!p || p.t !== "restore" || !(await monitor.getPass(p.e))) return { ok: false, error: "That link has expired. Ask for a new one." };
  return { ok: true, email: p.e, token: await signToken({ t: "pass", e: p.e, i: Date.now() }, env) };
}
