// Bot Workstation mobile PWA service worker.
// Cache-first for the app shell with network fallback; never caches API/WS.
const CACHE = "bw-mobile-shell-v1";
const APP_SHELL = [
  "/m/",
  "/m/app.js",
  "/m/style.css",
  "/m/icon.svg",
  "/manifest.webmanifest",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const lookup = req.mode === "navigate" ? new Request("/m/") : req;
    const hit = await cache.match(lookup, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        const cacheable = url.pathname.startsWith("/m/") || url.pathname === "/manifest.webmanifest" || url.pathname === "/sw.js";
        if (cacheable) cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (err) {
      if (req.mode === "navigate") {
        const shell = await cache.match("/m/");
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
