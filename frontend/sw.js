/* sw.js — Same-origin Service Worker for full Chrome Desktop & Android WebAPK installability.
 * Strictly NEVER intercepts or caches /listen/*, /api/*, /party/*, /covers/*, playlists, or SSE streams. */

const SHELL_CACHE = 'muega-shell-v3';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.add(new Request('/', { cache: 'reload' })))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .catch(() => {})
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const accept = req.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  // Strictly bypass all audio streams, Party Mode segments, API endpoints, covers, and playlists.
  const p = url.pathname;
  if (
    p.startsWith('/listen/') ||
    p.startsWith('/api/') ||
    p.startsWith('/party/') ||
    p.startsWith('/covers/') ||
    p === '/streams.m3u' ||
    p === '/streams.json'
  ) {
    return;
  }

  // Network-first document navigation with cached app-shell fallback so Android Chrome WebAPK
  // start_url & offline checks pass 100% while online users always receive fresh HTML.
  if (req.mode === 'navigate' || p === '/' || p === '/index.html') {
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches
              .open(SHELL_CACHE)
              .then((cache) => cache.put('/', copy))
              .catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/').then((r) => r || Response.error())),
    );
  }
});
