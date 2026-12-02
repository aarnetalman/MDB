/* MDB service worker: app shell offline + last-seen GitHub content as offline fallback. */
const VERSION = 'mdb-v2';
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'vendor/marked.umd.js', 'vendor/purify.min.js', 'vendor/hljs/highlight.min.js',
  ...['dockerfile', 'powershell', 'nginx', 'protobuf', 'latex', 'elixir', 'haskell', 'scala', 'dart', 'nix']
    .map(l => `vendor/hljs/languages/${l}.min.js`),
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'mdb-gh' && k !== 'mdb-cdn').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // GitHub API: always network; keep a copy so files you've read open offline.
  if (url.hostname === 'api.github.com') {
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open('mdb-gh').then(c => c.put(cacheKey(req), copy)); }
      return res;
    }).catch(() => caches.open('mdb-gh').then(c => c.match(cacheKey(req))).then(r => r || Response.error())));
    return;
  }

  // Pinned CDN modules (mermaid): cache first, they never change.
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.open('mdb-cdn').then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // App shell: network first (so updates land), cache fallback when offline.
  if (url.origin === self.location.origin) {
    e.respondWith(fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
  }
});

// Distinguish raw vs JSON responses for the same API URL.
function cacheKey(req) {
  const u = new URL(req.url);
  u.searchParams.set('__accept', req.headers.get('Accept') || '');
  return u.toString();
}
