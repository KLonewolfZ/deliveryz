// Caches the app shell so the customer app opens instantly and survives a flaky signal.
// API calls and the WebSocket always go to the network.
const CACHE = 'customer-shell-v2';
const SHELL = ['/customer/', '/customer/index.html', '/customer/manifest.webmanifest', '/customer/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || !url.pathname.startsWith('/customer/')) return;
  // Network first (fresh code), fall back to cache when offline.
  e.respondWith(fetch(e.request)
    .then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res; })
    .catch(() => caches.match(e.request)));
});

// ---------- Web Push: show money-in alerts even when the app is closed ----------
self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { title: e.data?.text() }; }
  e.waitUntil((async () => {
    // If the app is open and visible, the live in-app alert is enough; avoid a duplicate banner.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.some((w) => w.visibilityState === 'visible' && w.url.includes('/customer/'))) return;
    await self.registration.showNotification(msg.title || 'อิ่มไว', {
      body: msg.body || '', tag: msg.tag, renotify: true, icon: '/customer/icon.svg', badge: '/customer/icon.svg',
      data: { url: msg.url || '/customer/#/notifications' }, lang: 'th',
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/customer/#/notifications', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = wins.find((w) => w.url.includes('/customer/'));
    if (app) { await app.focus(); return app.navigate(url); }
    return self.clients.openWindow(url);
  })());
});
