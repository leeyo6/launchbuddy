// Makes the key pair for push notifications. Run once:  node scripts/vapid-keys.mjs
// Then store both as worker secrets (the public one is also safe to share):
//   npx wrangler secret put VAPID_PUBLIC
//   npx wrangler secret put VAPID_PRIVATE
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const b64u = b => Buffer.from(b).toString("base64url");
console.log("VAPID_PUBLIC  =", b64u(raw));
console.log("VAPID_PRIVATE =", jwk.d);
