// Caches only the app's own files, so it opens quickly, installs on a phone, and opens with no signal to fill in the
// check forms saved on an iPad (web/src/offline: those are kept, locked with a PIN, by the page, not here).
// API responses (records, documents, personal details) are NEVER cached by this worker.
const CACHE = 'pb-shell-v3';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/missinippi-logo.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // Built files have a content hash in their name, and the PDF reader's files never change within a version: a
  // cached copy is always right. Kept as they are fetched, so whatever the app has used opens with no signal.
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/pdfjs/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(e.request)) ?? fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; })));
    return;
  }
  // The page itself: always from the network so a new version shows up, and kept, so the copy used with no signal
  // is the one that matches the files kept above.
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok && !r.redirected && !url.pathname.startsWith('/outside-sign')) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put('/', copy)); }
      return r;
    }).catch(() => caches.match('/')));
  }
});
