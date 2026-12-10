/* Apex service worker — offline app shell + Web Push receiver.
 * Served from the origin root (/sw.js) so its scope covers the whole app.
 */
const CACHE = 'apex-shell-v51';
const SHELL = [
  '/',
  '/static/styles.css?v=command50',
  '/static/mobile.css?v=omni31',
  '/static/app.js?v=command50',
  '/static/world-launch.js?v=world3',
  '/static/world-launch.css?v=world2',
  '/apps',
  '/home',
  '/static/home.js?v=home34',
  '/static/home.css?v=home34',
  '/static/apps.js?v=apps32',
  '/static/apps.css?v=apps31',
  '/static/voice-mobile.js?v=command50',
  '/static/cst3d.js?v=omni30',
  '/static/marked.min.js',
  '/static/brand.css?v=brand40',
  '/static/theme.js',
  '/static/environment.js?v=environment44',
  '/static/environment.css?v=environment44',
  '/static/plugins.js?v=plugins44',
  '/static/scoped-memory.js',
  '/static/team.js',
  '/static/theme.css',
  '/static/icons/apex-refined.svg',
  '/static/icons/apex-chevron-mask.svg',
  '/static/icons/icon-192.png?v=chevron38',
  '/static/icons/icon-512.png?v=chevron38',
  '/static/icons/apple-touch-icon.png?v=chevron38',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('apex-shell-v') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    const pages = ['/', '/apps', '/home', '/companion', '/board', '/drive', '/study'];
    if (!pages.includes(url.pathname)) return;
    // Network-first for the shell so updates land when online.
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(url.pathname, copy)).catch(() => {}));
        }
        return res;
      }).catch(async () => {
        const cache = await caches.open(CACHE);
        return await cache.match(url.pathname) || await cache.match('/') || Response.error();
      })
    );
    return;
  }
  // Only public assets use the offline cache.
  if (!url.pathname.startsWith('/static/') && url.pathname !== '/manifest.webmanifest') return;
  if (req.headers.has('Range')) return;
  event.respondWith(
    caches.match(req, {cacheName: CACHE}).then((hit) => hit || fetch(req).then((res) => {
      if (res.status === 200) {
        const copy = res.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
      }
      return res;
    }))
  );
});

/* ---- Web Push ---- */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_e) { data = { body: event.data && event.data.text() }; }
  const title = data.title || 'Apex';
  const options = {
    body: data.body || '',
    icon: '/static/icons/icon-192.png?v=chevron38',
    badge: '/static/icons/icon-192.png?v=chevron38',
    tag: data.tag || data.dedup_key || undefined,
    renotify: !!data.renotify,
    data: { url: data.url || '/', kind: data.kind || 'info' },
    requireInteraction: data.priority === 'high',
  };
  // If a dashboard/PWA window is focused it already shows the WebSocket in-app
  // toast — skip the OS notification to avoid a double (unless high priority).
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const focused = list.some((c) => c.focused);
      if (focused && data.priority !== 'high') return;
      return self.registration.showNotification(title, options);
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.navigate(target).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
