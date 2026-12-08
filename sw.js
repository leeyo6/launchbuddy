// Offline support. Network first for the app's own files, so updates pushed to
// GitHub show up on the next open; the saved copy is only used when offline.
const CACHE = "launchbuddy-v5";
const SHELL = [
  "./", "index.html", "css/app.css", "js/app.js", "js/feed.js", "js/geo.js", "js/viewer.js", "js/live.js", "js/pass.js", "js/alerts.js",
  "shared/nominal.js",
  "shared/normalize.js", "data/spots.json", "manifest.webmanifest", "icons/icon.svg", "icons/icon-192.png",
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return; // feeds, maps, weather: straight to network
  e.respondWith(
    fetch(e.request)
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("index.html")))
  );
});

// Push alerts from the Monitor: delays, holds, scrubs, reminders.
self.addEventListener("push", e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { title: "LaunchBuddy", body: e.data?.text() || "" }; }
  e.waitUntil(self.registration.showNotification(m.title || "LaunchBuddy", {
    body: m.body || "",
    tag: m.tag || "launchbuddy",        // a newer alert for the same launch replaces the old one
    renotify: true,
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    data: { url: m.url || "./" },
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "./", self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) { await w.focus(); return w.navigate(url).catch(() => {}); }
    }
    return clients.openWindow(url);
  })());
});
