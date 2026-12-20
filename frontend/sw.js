/* sw.js — Minimal same-origin Service Worker for Chrome PWA installability.
 * Strictly NEVER intercepts or caches /listen/*, /api/*, /party/*, /covers/*, or SSE streams. */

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

  // Explicitly bypass all audio streams, Party Mode segments, API calls, SSE, and playlists.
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

  // Pass-through network fetch without caching live streams or breaking strict CSP.
  return;
});
