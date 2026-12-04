// The phone app's service worker (scope /pilot/). It makes the app installable and quick to open, and it
// shows reminder notifications. It caches ONLY the app's own static files: expiry dates, personal details
// and scanned documents are never stored on the phone by this worker.
const CACHE = 'pb-pilot-v1';
const SHELL = ['/pilot/', '/pilot/manifest.webmanifest', '/pilot/icon-192.png', '/pilot/missinippi-logo-600.png', '/pilot/missinippi-mark-128.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('pb-pilot-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith('/pilot/')) return;
  if (url.pathname.startsWith('/pilot/assets/')) {
    // Built files have a content hash in their name, so a cached copy is always right.
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(e.request)) ?? fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; })));
    return;
  }
  if (e.request.mode === 'navigate') {
    // Always try the network first so a new version shows up; fall back to the cached shell when offline.
    e.respondWith(fetch(e.request).then((r) => { if (r.ok) caches.open(CACHE).then((c) => c.put('/pilot/', r.clone())); return r; }).catch(() => caches.match('/pilot/')));
    return;
  }
  // Logo, icons, manifest: network first, cached copy when there is no signal.
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request).then((r) => r || Response.error())));
});

// The page tells the worker which built files it uses, so the app can open with no signal next time.
self.addEventListener('message', (e) => {
  const urls = (e.data && Array.isArray(e.data.cache) ? e.data.cache : []).filter((u) => typeof u === 'string' && new URL(u, location.origin).pathname.startsWith('/pilot/assets/'));
  if (urls.length) e.waitUntil(caches.open(CACHE).then((c) => c.addAll(urls)).catch(() => {}));
});

// Reminders sent by the server (Web Push). The payload is {title, body, url}.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'My Binder';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '', icon: '/pilot/icon-192.png', badge: '/pilot/icon-192.png', tag: d.tag || undefined, data: { url: d.url || '/pilot/alerts' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || '/pilot/alerts', location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if (c.url.startsWith(location.origin + '/pilot/') && 'focus' in c) { c.navigate(target); return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
