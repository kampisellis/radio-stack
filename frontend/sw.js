/* sw.js — Minimal same-origin Service Worker for Chrome Desktop & Android PWA installability.
 * Strictly NEVER intercepts or caches /listen/*, /api/*, /party/*, /covers/*, playlists, or SSE streams. */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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

  // Pure network pass-through for document navigation so Chromium recognizes a non-no-op
  // fetch handler for real PWA/WebAPK installation without caching live streams or breaking CSP.
  if (req.mode === 'navigate' || p === '/' || p === '/index.html') {
    event.respondWith(fetch(req));
  }
});
