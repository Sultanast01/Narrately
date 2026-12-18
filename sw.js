// Narrately service worker. The app itself is fetched fresh when online and falls back to the saved copy offline.
// Big files that never change (vendor, fonts, samples) are served from the saved copy first, to save data.
const CACHE = "narrately-v3";
const SHELL = ["./", "index.html", "styles.css", "app.js", "voice-worker.js", "config.js", "manifest.json", "icon-192.png", "icon-512.png", "icons/logo.svg", "fonts/gabarito.woff2", "fonts/atkinson.woff2", "vendor/supabase.min.js"];
const FIXED = /\/(vendor|fonts|samples|icons)\//;
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  // This also clears the 90 MB voice model that the old version kept.
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return; // never touch Supabase or voice downloads
  if (req.headers.has("range")) return; // Safari asks for sound in pieces, which the saved copy can't answer
  const fresh = () => fetch(req).then((res) => {
    if (res.status === 200) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)));
    }
    return res;
  });
  if (FIXED.test(url.pathname)) e.respondWith(caches.match(req).then((m) => m || fresh()));
  else e.respondWith(fresh().catch(() => caches.match(req).then((m) => m || (req.mode === "navigate" ? caches.match("index.html") : Response.error()))));
});
