/* Centrefit CRM service worker — offline plan builder (1 Dec 2026).
 *
 * What it does, and only this:
 *  - /_next/static/*, /plan-builder/* (symbols, PDF worker, templates): cache-first.
 *    Hashed or immutable, so a cached copy is always right.
 *  - Page navigations on this origin: network-first, with the last good copy of
 *    that path as the fallback. A plan URL (/plans/<id>) never seen on this
 *    device falls back to the editor shell with ?local=<id> so the IndexedDB
 *    copy can load. Login redirects are never cached.
 *  - Everything else (API, Supabase, RSC payloads, POSTs): untouched. A failed
 *    RSC fetch makes Next do a full navigation, which lands back here.
 */
const STATIC = 'cf-static-v1';
const ASSETS = 'cf-assets-v1';
const PAGES = 'cf-pages-v1';
const STATIC_CAP = 800;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([STATIC, ASSETS, PAGES]);
    for (const k of await caches.keys()) if (k.startsWith('cf-') && !keep.has(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'WARM' && Array.isArray(data.urls)) {
    event.waitUntil(warm(data.urls, data.cache === 'static' ? STATIC : ASSETS));
  }
});

async function warm(urls, cacheName) {
  const cache = await caches.open(cacheName);
  await Promise.all(urls.map(async (u) => {
    try {
      if (await cache.match(u)) return;
      const res = await fetch(u, { credentials: 'same-origin' });
      if (res.ok) await cache.put(u, res);
    } catch { /* offline or 404 — next time */ }
  }));
}

async function trim(cacheName, cap) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= cap) return;
  for (const k of keys.slice(0, keys.length - cap)) await cache.delete(k);
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: false });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok && (res.type === 'basic' || res.type === 'default')) {
    cache.put(request, res.clone()).then(() => { if (cacheName === STATIC) trim(STATIC, STATIC_CAP); }).catch(() => {});
  }
  return res;
}

const UUID_RE = /^\/plans\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function pageKey(url) {
  // Query strings don't change which shell is served; the client reads them.
  return new Request(url.origin + url.pathname, { method: 'GET' });
}

async function navigate(request, url) {
  const cache = await caches.open(PAGES);
  const key = pageKey(url);
  try {
    const res = await fetch(request);
    // Only remember real pages: a login bounce or an error must never replace
    // a good cached shell.
    if (res.ok && !res.redirected && res.status === 200 && !url.pathname.startsWith('/login')) {
      cache.put(key, res.clone()).catch(() => {});
    }
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    const m = UUID_RE.exec(url.pathname);
    if (m) {
      const shell = await cache.match(pageKey(new URL('/plans/new', url.origin)));
      if (shell) return Response.redirect(`/plans/new?local=${m[1]}`, 302);
    }
    if (url.pathname.startsWith('/plans')) {
      const shell = await cache.match(pageKey(new URL('/plans/new', url.origin)));
      if (shell) return shell;
    }
    return offlinePage(err);
  }
}

function offlinePage() {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — Centrefit CRM</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#e5e7eb;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem}p{color:#94a3b8;margin:.25rem 0}a{display:inline-block;margin-top:1rem;padding:.5rem 1rem;border-radius:.5rem;background:#1d4ed8;color:#fff;text-decoration:none}</style></head>
<body><main><h1>You're offline</h1><p>This page hasn't been saved on this device.</p><p>The plan builder and any plan you've opened before still work.</p><a href="/plans">Open plans</a></main></body></html>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/_next/static/')) { event.respondWith(cacheFirst(request, STATIC)); return; }
  if (url.pathname.startsWith('/plan-builder/')) { event.respondWith(cacheFirst(request, ASSETS)); return; }
  if (/\.(?:woff2?|ttf|otf)$/.test(url.pathname)) { event.respondWith(cacheFirst(request, STATIC)); return; }

  if (request.mode === 'navigate' && !request.headers.get('RSC') && !url.searchParams.has('_rsc')) {
    if (url.pathname.startsWith('/api/')) return;
    event.respondWith(navigate(request, url));
  }
});
