// Bot Workstation mobile PWA service worker.
// Cache-first for the app shell with network fallback; never caches API/WS.
const CACHE = "bw-mobile-shell-v2";
const APP_SHELL = [
  "/m/",
  "/m/app.js",
  "/m/style.css",
  "/m/icon.svg",
  "/manifest.webmanifest",
];

// The shell is served at /m/ by the core; when bundled inside the native app
// (Android/iOS) the document root is /. Precache relative to the SW scope so
// both cases work from one file.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(APP_SHELL.map((p) => new URL(p, self.registration.scope).href)))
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

  // Keys are scope-relative so the same worker works at /m/ (served PWA) and
  // at / (bundled app shell).
  const scope = self.registration.scope;
  const shellKey = new Request(scope);
  const cacheable = url.pathname.startsWith("/m/") || url.pathname === "/manifest.webmanifest" || url.pathname === "/sw.js";

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const lookup = req.mode === "navigate" ? shellKey : req;
    const hit = await cache.match(lookup, { ignoreSearch: true });
    // Stale-while-revalidate: serve the cached shell instantly, but always
    // refresh it in the background so updated app.js and style.css are
    // picked up instead of freezing at the first-installed version.
    const refresh = fetch(req).then(async (res) => {
      if (res && res.ok && cacheable) {
        const key = req.mode === "navigate" ? shellKey : req;
        await cache.put(key, res.clone()).catch(() => {});
      }
      return res;
    }).catch((err) => {
      if (hit) return hit;
      if (req.mode === "navigate") {
        return cache.match(shellKey).then((shell) => {
          if (shell) return shell;
          throw err;
        });
      }
      throw err;
    });
    if (hit) {
      event.waitUntil(refresh.catch(() => {}));
      return hit;
    }
    return refresh;
  })());
});
