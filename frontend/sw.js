// 每次发布前端都要改 VERSION，客户端才会拿到新文件。
const VERSION = 'v1.2-production-1';
const CACHE = 'schedule-' + VERSION;

const ASSETS = [
  '/',
  '/css/app.css',
  '/manifest.json',
  '/js/app.js', '/js/config.js', '/js/time.js', '/js/uuid.js', '/js/db.js', '/js/api.js', '/js/sync.js', '/js/domain.js',
  '/js/ui/common.js', '/js/ui/rows.js', '/js/ui/today.js', '/js/ui/history.js', '/js/ui/cycle.js', '/js/ui/templates.js', '/js/ui/auth.js',
  '/icons/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png', '/icons/apple-touch-icon.png',
];

// 本地开发时优先走网络，避免改了代码还看到旧缓存
const DEV = ['localhost', '127.0.0.1', '[::1]'].includes(self.location.hostname);

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('schedule-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;           // API 不缓存，由应用回退到 IndexedDB

  // 页面导航：单页应用，一律用缓存的 "/"
  const key = req.mode === 'navigate' ? '/' : url.pathname;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (DEV) {
      try {
        const res = await fetch(req.mode === 'navigate' ? '/' : req);
        if (res.ok) cache.put(key, res.clone());
        return res;
      } catch {
        return (await cache.match(key)) || Response.error();
      }
    }
    const hit = await cache.match(key);
    if (hit) return hit;
    try {
      const res = await fetch(req.mode === 'navigate' ? '/' : req);
      if (res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    } catch {
      return (await cache.match('/')) || Response.error();
    }
  })());
});
