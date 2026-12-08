// The Monitor: one always-on agent (a Durable Object with a 1-minute alarm) that watches the
// launches people care about, verifies every change before telling anyone, and sends alerts.
//
// What it watches: US launches in the next 24 h, anything someone has open in the app,
// and anything with alert subscribers. Closer to liftoff = checked more often.
//
// How a change is verified before an alert goes out (delays especially):
//   1. Launch Library 2 reports something new (time, precision or status).
//   2. It's held as "pending" and re-read a minute later. Confirmed when it reads the same twice,
//      or RocketLaunch.Live independently agrees, or (if we're rate-limited) it has stood for 10 min.
//   3. Older copies (last_updated going backwards) are ignored, so a stale cache can't undo a delay.
//   4. Only then: the change is logged, the app shows it, and subscribers get one push each.
import { DurableObject } from "cloudflare:workers";
import { fetchLL2One, fetchRLL, matchRLL, fetchNWS } from "./sources.js";
import { sendPush, pushConfigured } from "./webpush.js";
import { isPrecise } from "../../shared/nominal.js";

const MIN = 60 * 1000, HOUR = 60 * MIN;
const keyOf = l => `${l.net}|${isPrecise(l) ? "p" : "i"}|${l.status?.abbrev || "TBD"}`;

function span(min) {
  const a = Math.abs(Math.round(min));
  if (a < 60) return `${a} min`;
  const h = Math.floor(a / 60), m = a % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
const short = l => (l.mission || l.name || "Launch").split("|").pop().trim();

// What changed, in priority order. Returns null if nothing anyone needs to hear about.
export function describeChange(prev, next) {
  const a0 = prev.status?.abbrev, a1 = next.status?.abbrev;
  const shift = isPrecise(prev) && isPrecise(next) ? (Date.parse(next.net) - Date.parse(prev.net)) / MIN : 0;
  if (a1 !== a0) {
    if (a1 === "In Flight") return { kind: "liftoff" };
    if (a1 === "Success") return { kind: "success" };
    if (a1 === "Failure" || a1 === "Partial Failure") return { kind: "failure" };
    if (a1 === "Hold") return { kind: "hold" };
  }
  if (isPrecise(prev) && (!isPrecise(next) || Math.abs(shift) >= 12 * 60)) return { kind: "scrub", shift };
  if (shift <= -1) return { kind: "earlier", shift };
  if (shift >= 1) return { kind: "delay", shift };
  if (a0 === "Hold" && a1 === "Go") return { kind: "resume" };
  if (!isPrecise(prev) && isPrecise(next)) return { kind: "time-set" };
  if (a1 === "Go" && a0 !== "Go") return { kind: "go" };
  return null;
}

// The words on someone's lock screen. Times in their own time zone.
export function messageFor(kind, prev, next, tz) {
  const fmt = iso => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz || "America/New_York" });
  const day = iso => new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: tz || "America/New_York" });
  const n = short(next);
  const was = isPrecise(prev) ? ` (was ${fmt(prev.net)})` : "";
  switch (kind) {
    case "delay": return { title: `${n}: delayed ${span((Date.parse(next.net) - Date.parse(prev.net)) / MIN)}`, body: `New liftoff ${fmt(next.net)}${was}.` };
    case "earlier": return { title: `⚠️ ${n} moved EARLIER`, body: `New liftoff ${fmt(next.net)}${was}. ${span((Date.parse(prev.net) - Date.parse(next.net)) / MIN)} sooner than planned.` };
    case "hold": return { title: `${n}: countdown on hold`, body: next.holdReason ? `${next.holdReason}. Stay put: holds often resume.` : "Stay put: holds often resume." };
    case "resume": return { title: `${n}: back on`, body: `Go for launch. Liftoff ${fmt(next.net)}.` };
    case "scrub": return { title: `${n}: scrubbed`, body: isPrecise(next) ? `Not today. Next try ${day(next.net)} at ${fmt(next.net)}.` : "Not today. The next date isn't set yet." };
    case "time-set": return { title: `${n}: time confirmed`, body: `Liftoff ${day(next.net)} at ${fmt(next.net)}.` };
    case "go": return { title: `${n}: Go for launch`, body: `Liftoff ${fmt(next.net)}.` };
    case "liftoff": return { title: `${n}: liftoff! 🚀`, body: "It's on its way. The sound follows a little later." };
    case "success": return { title: `${n}: launched successfully`, body: "Thanks for watching with LaunchBuddy." };
    case "failure": return { title: `${n}: launch failure`, body: next.failReason || "The launch did not reach orbit." };
    case "t30": return { title: `${n} in 30 minutes`, body: `Liftoff ${fmt(next.net)}. Be set up and facing the pad.` };
    case "t5": return { title: `${n}: 5 minutes!`, body: "Look toward the pad. Open LaunchBuddy for the viewfinder." };
    default: return null;
  }
}

export class Monitor extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS launches (
        id TEXT PRIMARY KEY, data TEXT NOT NULL, confirmed INTEGER DEFAULT 0, checked_at INTEGER,
        next_check INTEGER DEFAULT 0, pending TEXT, verify TEXT, wx TEXT, wx_at INTEGER DEFAULT 0,
        wx_url TEXT, viewed_at INTEGER DEFAULT 0, fails INTEGER DEFAULT 0, net INTEGER, news TEXT);
      CREATE TABLE IF NOT EXISTS subs (
        endpoint TEXT NOT NULL, launch_id TEXT NOT NULL, sub TEXT NOT NULL, tz TEXT,
        created_at INTEGER, sent TEXT DEFAULT '[]', PRIMARY KEY (endpoint, launch_id));
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, launch_id TEXT, at INTEGER, kind TEXT, text TEXT);
      CREATE TABLE IF NOT EXISTS passes (email TEXT PRIMARY KEY, created_at INTEGER, ref TEXT);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  // ---------- small helpers
  meta(k, d = null) {
    const r = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return r ? JSON.parse(r.v) : d;
  }
  setMeta(k, v) { this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, JSON.stringify(v)); }
  log(launchId, kind, text, now = Date.now()) {
    this.sql.exec("INSERT INTO events (launch_id, at, kind, text) VALUES (?, ?, ?, ?)", launchId, now, kind, text);
  }
  row(id) { return this.sql.exec("SELECT * FROM launches WHERE id = ?", id).toArray()[0] || null; }
  track(l, now = Date.now()) {
    if (!l?.id || !l.net) return;
    if (this.row(l.id)) return;
    this.sql.exec("INSERT INTO launches (id, data, next_check, net) VALUES (?, ?, ?, ?)", l.id, JSON.stringify(l), now, Date.parse(l.net));
  }
  async ensureAlarm(ms = 1000) {
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > Date.now() + ms) await this.ctx.storage.setAlarm(Date.now() + ms);
  }

  // LL2 calls allowed this hour. Without a key the free limit is 15/hour and the feed cron uses 8.
  takeBudget(now = Date.now()) {
    const hour = Math.floor(now / HOUR);
    const b = this.meta("budget", { hour, n: 0 });
    if (b.hour !== hour) { b.hour = hour; b.n = 0; }
    const cap = this.env.LL2_API_KEY ? 150 : 5;
    if (b.n >= cap) return false;
    b.n += 1;
    this.setMeta("budget", b);
    return true;
  }

  // How long until we should look again.
  interval(l, now, hasKey) {
    const toGo = (Date.parse(l.net) - now) / MIN;
    if (toGo < 60 && toGo > -40) return hasKey ? 1 * MIN : 10 * MIN;
    if (toGo < 6 * 60) return hasKey ? 3 * MIN : 12 * MIN;
    if (toGo < 24 * 60) return 30 * MIN;
    return 3 * HOUR;
  }

  // Verification state as the app should see it right now.
  verifyView(row, now = Date.now()) {
    const v = row.verify ? JSON.parse(row.verify) : {};
    const scrubbed = Boolean(v.scrub && now < v.scrub.until);
    return { agree: v.agree ?? null, pending: Boolean(row.pending), scrubbed, sources: v.sources || ["ll2"], singleSource: Boolean(v.singleSource) };
  }

  // ---------- RPC: called by the worker for each request
  async getLaunch(id, fallback = null) {
    const now = Date.now();
    if (fallback) this.track(fallback, now);
    const row = this.row(id);
    if (!row) return null;
    this.sql.exec("UPDATE launches SET viewed_at = ? WHERE id = ?", now, id);
    await this.ensureAlarm(row.checked_at ? 60 * 1000 : 1000);
    const events = this.sql.exec("SELECT at, kind, text FROM events WHERE launch_id = ? AND kind != 'check' ORDER BY id DESC LIMIT 5", id).toArray();
    return {
      launch: JSON.parse(row.data),
      checkedAt: row.checked_at ? new Date(row.checked_at).toISOString() : null,
      verify: this.verifyView(row, now),
      wx: row.wx ? JSON.parse(row.wx) : null,
      events,
    };
  }

  async subscribe(launch, sub, tz) {
    if (!sub?.endpoint || !(/^https:\/\//.test(sub.endpoint) || (this.env.ALLOW_HTTP_PUSH === "1" && /^http:\/\/127\./.test(sub.endpoint))) || !sub.keys?.p256dh || !sub.keys?.auth) return { ok: false, error: "bad subscription" };
    const now = Date.now();
    this.track(launch, now);
    this.sql.exec(
      "INSERT INTO subs (endpoint, launch_id, sub, tz, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint, launch_id) DO UPDATE SET sub = excluded.sub, tz = excluded.tz",
      sub.endpoint, launch.id, JSON.stringify(sub), tz || null, now);
    await this.ensureAlarm(2000);
    return { ok: true };
  }

  async unsubscribe(endpoint, launchId) {
    this.sql.exec("DELETE FROM subs WHERE endpoint = ? AND launch_id = ?", endpoint, launchId);
    return { ok: true };
  }

  async subscribed(endpoint) {
    return this.sql.exec("SELECT launch_id FROM subs WHERE endpoint = ?", endpoint).toArray().map(r => r.launch_id);
  }

  // Send a test notification to one subscription (from the app's "Alerts on" sheet).
  async testPush(sub) {
    if (!pushConfigured(this.env)) return { ok: false, error: "push not configured" };
    const r = await sendPush(sub, { title: "LaunchBuddy alerts are on ✓", body: "You'll hear about delays, holds and scrubs here.", tag: "test" }, this.env, { ttl: 300 });
    return { ok: r.ok, status: r.status };
  }

  // ---------- RPC: Launch Pass records
  async getPass(email) { return this.sql.exec("SELECT * FROM passes WHERE email = ?", email).toArray()[0] || null; }
  async addPass(email, ref) {
    this.sql.exec("INSERT OR IGNORE INTO passes (email, created_at, ref) VALUES (?, ?, ?)", email, Date.now(), ref || null);
    return this.getPass(email);
  }
  // true if allowed (and records the use); false if called again within `ms`.
  async rateLimit(key, ms) {
    const now = Date.now();
    const last = this.meta(`rl:${key}`, 0);
    if (now - last < ms) return false;
    this.setMeta(`rl:${key}`, now);
    return true;
  }

  async kick() { await this.ensureAlarm(1000); return { ok: true }; }

  async status() {
    const now = Date.now();
    const rows = this.sql.exec("SELECT * FROM launches ORDER BY net").toArray();
    const subCount = Object.fromEntries(this.sql.exec("SELECT launch_id, COUNT(*) AS n FROM subs GROUP BY launch_id").toArray().map(r => [r.launch_id, r.n]));
    return {
      now: new Date(now).toISOString(),
      alarm: (await this.ctx.storage.getAlarm()) ? new Date(await this.ctx.storage.getAlarm()).toISOString() : null,
      lastTick: this.meta("lastTick"),
      budget: this.meta("budget"),
      rllAt: this.meta("rllAt"),
      pushReady: pushConfigured(this.env),
      launches: rows.map(r => {
        const l = JSON.parse(r.data);
        return {
          id: r.id, name: short(l), net: l.net, status: l.status?.abbrev, precise: isPrecise(l),
          checkedAt: r.checked_at ? new Date(r.checked_at).toISOString() : null,
          nextCheck: r.next_check ? new Date(r.next_check).toISOString() : null,
          verify: this.verifyView(r, now), pending: r.pending ? JSON.parse(r.pending) : null,
          weather: r.wx ? JSON.parse(r.wx) : null, subs: subCount[r.id] || 0, fails: r.fails,
        };
      }),
      events: this.sql.exec("SELECT launch_id, at, kind, text FROM events ORDER BY id DESC LIMIT 40").toArray()
        .map(e => ({ ...e, at: new Date(e.at).toISOString() })),
    };
  }

  // ---------- the loop
  async alarm() {
    const now = Date.now();
    let hot = false;
    try {
      hot = await this.tick(now);
    } catch (e) {
      this.log(null, "error", String(e?.stack || e).slice(0, 500), now);
    } finally {
      this.setMeta("lastTick", new Date(now).toISOString());
      // Every minute while anything is close; otherwise every 10 minutes. Never stops.
      await this.ctx.storage.setAlarm(Date.now() + (Number(this.env.TICK_MS) || (hot ? MIN : 10 * MIN))); // TICK_MS: tests only
    }
  }

  async tick(now) {
    const env = this.env;
    const hasKey = Boolean(env.LL2_API_KEY);

    // 1. Pick up US launches in the next 24 h from the main feed.
    const lastFeed = this.meta("feedAt", 0);
    if (now - lastFeed > 5 * MIN) {
      this.setMeta("feedAt", now);
      const feed = await env.FEED.get("feed:v2", "json").catch(() => null);
      for (const l of feed?.launches || []) {
        const t = Date.parse(l.net);
        if (l.location?.country === "US" && t > now - HOUR && t < now + 24 * HOUR) this.track(l, now);
      }
    }

    // 2. Clean up: launches long gone, and their subscriptions.
    this.sql.exec("DELETE FROM subs WHERE launch_id IN (SELECT id FROM launches WHERE net < ?)", now - 12 * HOUR);
    this.sql.exec("DELETE FROM launches WHERE net < ? AND id NOT IN (SELECT launch_id FROM subs)", now - 12 * HOUR);
    this.sql.exec("DELETE FROM events WHERE id < (SELECT MAX(id) - 500 FROM events)");

    // 3. Which launches matter right now.
    const subs = new Set(this.sql.exec("SELECT DISTINCT launch_id FROM subs").toArray().map(r => r.launch_id));
    const rows = this.sql.exec("SELECT * FROM launches").toArray().filter(r => {
      const toGo = r.net - now;
      return subs.has(r.id) || r.viewed_at > now - 20 * MIN || (toGo > -HOUR && toGo < 24 * HOUR);
    });
    const hot = rows.some(r => r.pending || (r.net - now < 6 * HOUR && r.net - now > -HOUR));

    // 4. Second source, at most every 5 min while something is within a day.
    let rll = this.meta("rll", null);
    if (rows.some(r => Math.abs(r.net - now) < 24 * HOUR) && now - this.meta("rllAt", 0) > 5 * MIN) {
      this.setMeta("rllAt", now);
      const fresh = await fetchRLL(env);
      if (fresh) { rll = fresh; this.setMeta("rll", fresh); }
    }

    // 5. Check what's due, closest to liftoff first. Subscribed and on-screen launches go first.
    const order = rows.slice().sort((a, b) =>
      (subs.has(b.id) || b.viewed_at > now - 20 * MIN) - (subs.has(a.id) || a.viewed_at > now - 20 * MIN) ||
      Math.abs(a.net - now) - Math.abs(b.net - now));
    for (const r of order) {
      // The second source moving away from us is a reason to look again right now.
      // (Once per new second-source time, so a lasting disagreement can't eat the data budget.)
      const cur = JSON.parse(r.data);
      const m = r.id.startsWith("test-") ? null : matchRLL(cur, rll);
      const v = r.verify ? JSON.parse(r.verify) : {};
      const nudged = m?.net && isPrecise(cur) && Math.abs(Date.parse(m.net) - Date.parse(cur.net)) > 3 * MIN &&
        r.next_check > now + 2 * MIN && v.nudgedFor !== m.net;
      if (r.next_check > now && !nudged) continue;
      if (nudged) {
        this.sql.exec("UPDATE launches SET verify = ? WHERE id = ?", JSON.stringify({ ...v, nudgedFor: m.net }), r.id);
        this.log(r.id, "verify", `RocketLaunch.Live shows ${m.net}: re-checking now`, now);
        r.verify = JSON.stringify({ ...v, nudgedFor: m.net });
      }
      if (!this.takeBudget(now)) {
        this.log(r.id, "check", "Waiting: hourly data limit reached", now);
        break;
      }
      await this.check(r, rll, now, hasKey);
    }

    // 6. Weather at launch time for US launches within a week.
    for (const r of rows) {
      const l = JSON.parse(this.row(r.id).data);
      if (l.location?.country !== "US" || l.pad?.lat == null) continue;
      const toGo = Date.parse(l.net) - now;
      const every = toGo < 3 * HOUR ? 15 * MIN : 30 * MIN;
      if (toGo < -HOUR || toGo > 7 * 24 * HOUR || now - r.wx_at < every) continue;
      const got = await fetchNWS(l.pad.lat, l.pad.lon, l.net, env, r.wx_url);
      this.sql.exec("UPDATE launches SET wx_at = ?, wx_url = COALESCE(?, wx_url), wx = COALESCE(?, wx) WHERE id = ?",
        now, got?.forecastUrl || null, got?.wx ? JSON.stringify(got.wx) : null, r.id);
    }

    // 7a. Retry: news that didn't reach someone (phone offline, push service hiccup) for 30 min.
    for (const id of subs) {
      const r = this.row(id);
      const news = r?.news ? JSON.parse(r.news) : null;
      if (news && now - news.at < 30 * MIN) await this.notify(id, news.kind, news.prev, news.next, now, 3600, news.at);
    }

    // 7. Reminders for subscribers: 30 and 5 minutes before a confirmed, Go launch.
    for (const id of subs) {
      const r = this.row(id);
      if (!r) continue;
      const l = JSON.parse(r.data);
      if (!isPrecise(l) || l.status?.abbrev !== "Go" || r.pending) continue;
      const toGo = (Date.parse(l.net) - now) / MIN;
      if (toGo <= 31 && toGo > 25) await this.notify(id, "t30", l, l, now, 15 * 60);
      else if (toGo <= 6 && toGo > 1) await this.notify(id, "t5", l, l, now, 5 * 60);
    }
    return hot;
  }

  // Read one launch from LL2 and run it through verification.
  async check(r, rll, now, hasKey) {
    const env = this.env;
    const cur = JSON.parse(r.data);
    if (r.id.startsWith("test-")) { // development test launches aren't in Launch Library 2
      this.sql.exec("UPDATE launches SET confirmed = 1, checked_at = ?, next_check = ? WHERE id = ?", now, now + 5 * MIN, r.id);
      return;
    }
    const { launch: got, status } = await fetchLL2One(r.id, env);
    if (!got) {
      const fails = r.fails + 1;
      const back = status === 404 ? HOUR : Math.min(30 * MIN, 2 * MIN * fails);
      this.sql.exec("UPDATE launches SET fails = ?, next_check = ? WHERE id = ?", fails, now + back, r.id);
      this.log(r.id, "check", `Launch Library 2 unavailable (HTTP ${status || "timeout"}), retrying`, now);
      return;
    }
    // Integrity: never let an older copy overwrite newer data.
    if (cur.lastUpdated && got.lastUpdated && Date.parse(got.lastUpdated) < Date.parse(cur.lastUpdated)) {
      this.sql.exec("UPDATE launches SET checked_at = ?, next_check = ?, fails = 0 WHERE id = ?", now, now + this.interval(cur, now, hasKey), r.id);
      this.log(r.id, "check", "Ignored an older copy of the launch data", now);
      return;
    }
    // Integrity: the pad shouldn't move. If it does, keep the change but say so.
    if (cur.pad?.lat != null && got.pad?.lat != null && (Math.abs(cur.pad.lat - got.pad.lat) > 0.02 || Math.abs(cur.pad.lon - got.pad.lon) > 0.02)) {
      this.log(r.id, "verify", `Pad changed: ${cur.pad.name} → ${got.pad.name}`, now);
    }

    const m = matchRLL(got, rll);
    const agree = m?.net && isPrecise(got) ? Math.abs(Date.parse(m.net) - Date.parse(got.net)) <= 3 * MIN : null;
    const v = r.verify ? JSON.parse(r.verify) : {};
    const sources = m ? ["ll2", "rocketlaunch.live"] : ["ll2"];

    const same = keyOf(got) === keyOf(cur);
    if (same || !r.confirmed) {
      // Nothing important changed (or first reading): refresh details, keep going.
      const verify = { ...v, agree, sources, singleSource: false };
      this.sql.exec("UPDATE launches SET data = ?, confirmed = 1, checked_at = ?, next_check = ?, pending = NULL, verify = ?, fails = 0, net = ? WHERE id = ?",
        JSON.stringify(got), now, now + this.interval(got, now, hasKey), JSON.stringify(verify), Date.parse(got.net), r.id);
      if (!r.confirmed) this.log(r.id, "check", `Tracking: ${short(got)}, ${got.status?.abbrev}, ${got.net}`, now);
      if (agree === false && v.agree !== false) this.log(r.id, "verify", `Sources disagree: RocketLaunch.Live says ${m.net}`, now);
      return;
    }

    // Something changed. Hold it until it's confirmed.
    let pend = r.pending ? JSON.parse(r.pending) : null;
    if (pend && pend.key === keyOf(got)) pend.reads += 1;
    else pend = { key: keyOf(got), reads: 1, first: now };
    const byRead = pend.reads >= 2;
    const byAgree = agree === true;
    const byTime = now - pend.first >= 10 * MIN;

    if (!(byRead || byAgree || byTime)) {
      const recheck = hasKey ? 45 * 1000 : 5 * MIN;
      this.sql.exec("UPDATE launches SET pending = ?, checked_at = ?, next_check = ?, fails = 0 WHERE id = ?", JSON.stringify(pend), now, now + recheck, r.id);
      this.log(r.id, "verify", `Possible change (${cur.status?.abbrev} ${cur.net} → ${got.status?.abbrev} ${got.net}), re-checking`, now);
      return;
    }

    const change = describeChange(cur, got);
    const how = byRead ? "confirmed on re-check" : byAgree ? "confirmed by RocketLaunch.Live" : "standing for 10 min (single source)";
    const verify = { ...v, agree, sources, singleSource: !byRead && !byAgree };
    if (change?.kind === "scrub") verify.scrub = { at: now, prevNet: cur.net, until: Date.parse(cur.net) + 6 * HOUR };
    if (change && ["go", "resume", "liftoff", "success"].includes(change.kind)) delete verify.scrub;
    this.sql.exec("UPDATE launches SET data = ?, checked_at = ?, next_check = ?, pending = NULL, verify = ?, fails = 0, net = ? WHERE id = ?",
      JSON.stringify(got), now, now + this.interval(got, now, hasKey), JSON.stringify(verify), Date.parse(got.net), r.id);
    this.log(r.id, change?.kind || "update", `${change ? change.kind.toUpperCase() : "Update"}: ${cur.status?.abbrev} ${cur.net} → ${got.status?.abbrev} ${got.net} (${how})`, now);
    if (change) {
      this.sql.exec("UPDATE launches SET news = ? WHERE id = ?", JSON.stringify({ kind: change.kind, prev: cur, next: got, at: now }), r.id);
      await this.notify(r.id, change.kind, cur, got, now);
    }
  }

  // One push per subscriber per piece of news.
  // newsAt: only people who subscribed before the news happened get it on a retry.
  async notify(launchId, kind, prev, next, now, ttl = 3600, newsAt = null) {
    if (!pushConfigured(this.env)) return;
    const dedupe = `${kind}|${next.net}|${next.status?.abbrev}`;
    const subs = this.sql.exec("SELECT * FROM subs WHERE launch_id = ?", launchId).toArray()
      .filter(s => !JSON.parse(s.sent || "[]").includes(dedupe) && (newsAt == null || s.created_at <= newsAt));
    if (!subs.length) return;
    let sent = 0, gone = 0;
    for (const s of subs) {
      const already = JSON.parse(s.sent || "[]");
      if (already.includes(dedupe)) continue;
      const msg = messageFor(kind, prev, next, s.tz);
      if (!msg) continue;
      const r = await sendPush(JSON.parse(s.sub), { ...msg, tag: launchId, url: `./#/l/${encodeURIComponent(launchId)}`, launchId, kind },
        this.env, { ttl, urgency: "high", topic: launchId.replace(/-/g, "") });
      if (r.gone) { this.sql.exec("DELETE FROM subs WHERE endpoint = ? AND launch_id = ?", s.endpoint, launchId); gone++; continue; }
      if (r.ok) {
        sent++;
        this.sql.exec("UPDATE subs SET sent = ? WHERE endpoint = ? AND launch_id = ?", JSON.stringify([...already, dedupe].slice(-30)), s.endpoint, launchId);
      }
    }
    this.log(launchId, "push", `${kind}: sent ${sent} of ${subs.length}${gone ? `, removed ${gone} expired` : ""}`, now);
  }
}
