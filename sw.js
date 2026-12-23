/* Service worker minimal : l'app doit fonctionner hors ligne une fois installée.
   Bump CACHE à chaque déploiement pour forcer la mise à jour. */
const CACHE = 'recharge-v11';

const ASSETS = [
  './',
  './index.html',
  './en-route.html',
  './analytics.js',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      // `reload` : ignorer le cache HTTP du navigateur, sinon une version vieille de
      // quelques minutes pourrait être remise en cache sous le nouveau nom.
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache d'abord, rafraîchi en arrière-plan : ouverture instantanée et hors ligne fiable.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;

  // Les pages (calculateur, En route) : réseau d'abord, pour qu'une nouvelle version
  // s'affiche dès la première ouverture ; le cache prend le relais hors ligne ou si le
  // réseau tarde plus de 3 secondes.
  if (req.mode === 'navigate') {
    e.respondWith(
      new Promise(resolve => {
        let done = false;
        const fromCache = () => caches.match(req).then(hit => hit || caches.match('./index.html'));
        const t = setTimeout(() => fromCache().then(hit => { if (hit && !done) { done = true; resolve(hit); } }), 3000);
        fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
          if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
          if (!done) { done = true; clearTimeout(t); resolve(res); }
        }).catch(() => fromCache().then(hit => { if (!done) { done = true; clearTimeout(t); resolve(hit || Response.error()); } }));
      })
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => hit);

      return hit || net;
    })
  );
});
