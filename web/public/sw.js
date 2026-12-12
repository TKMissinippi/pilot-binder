// Keeps the app's own files on the device, so it opens quickly, installs on a phone, and opens with no signal to
// fill in the check forms saved on an iPad (web/src/offline: those are kept, locked with a PIN, by the page, not here).
// API responses (records, documents, personal details) are NEVER cached by this worker.
//
// Every file of the build is stored when the worker installs, not as the app happens to fetch them: the first
// visit with signal is enough, and a new version is stored whole before it replaces the old one. The build fills
// in BUILD and FILES below (web/vite.config.ts); each build has its own cache, so the page kept for use with no
// signal always matches the files kept with it.
const BUILD = '__PB_BUILD__';
const FILES = ['__PB_FILES__'];
const built = !BUILD.startsWith('__');
const CACHE = `pb-shell-${built ? BUILD : 'dev'}`;
/** Marks a cache that holds the whole build (the page asks: web/src/offline/stored.ts). */
const STORED = '/__pb-stored';

// A file is kept only when it is really that file: the server answers a missing file, or a lapsed beta access
// code, with a page.
const good = (r, page) => r.ok && !r.redirected && (page || !(r.headers.get('content-type') ?? '').includes('text/html'));
async function store(c, url) {
  const r = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' });
  if (!good(r, url === '/')) throw new Error(`Could not store ${url} (${r.status})`);
  await c.put(url, r);
}
async function storeAll() {
  const c = await caches.open(CACHE);
  const list = ['/', ...(built ? FILES : ['/manifest.webmanifest', '/missinippi-logo.png'])];
  // A few at a time: a burst of every file at once would count against the server's request limit.
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < list.length) await store(c, list[next++]); }));
  await c.put(STORED, new Response(BUILD, { headers: { 'content-type': 'text/plain' } }));
}
// If a file cannot be fetched the install fails, the worker before this one stays, and the browser tries again
// on the next visit.
self.addEventListener('install', (e) => { e.waitUntil(storeAll().then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('pb-shell-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/pilot/') || url.pathname === STORED) return;
  // The page itself: from the network, so a new version shows up at once; with no connection, the stored one.
  if (e.request.mode === 'navigate') {
    if (url.pathname.startsWith('/outside-sign')) return;
    e.respondWith(fetch(e.request).catch(() => caches.open(CACHE).then((c) => c.match('/')).then((r) => r ?? Response.error())));
    return;
  }
  // Built files (a content hash in their name) and the PDF reader's files never change within a version: the stored
  // copy is always right. One not stored yet (the page is newer than this worker, or one of the PDF reader's
  // character maps, which are not stored up front) is fetched and kept.
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/pdfjs/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(url.pathname)) ?? fetch(e.request).then((r) => { if (good(r, false)) c.put(url.pathname, r.clone()); return r; })));
    return;
  }
  // Logo (the office can change it), icons, manifest: from the network, the stored copy with no connection.
  e.respondWith(fetch(e.request).catch(() => caches.open(CACHE).then((c) => c.match(url.pathname)).then((r) => r ?? Response.error())));
});
