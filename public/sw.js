const SHARE_CACHE = 'ds-shared-target-v1';
const SHELL_CACHE = 'usedrive-shell-v1';
const SHELL_ASSETS = ['/', '/manifest.webmanifest', '/pwa-192x192.png', '/pwa-512x512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHARE_CACHE && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

// Capture Android / OS Share Target POST (text, links, screenshots, files)
// and provide offline-resilient navigation + static asset caching for iOS/Android PWAs
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/share-target' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  // Never cache API calls, OAuth, or cross-origin Drive requests
  if (
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/__ds_')
  ) {
    return;
  }

  // Navigation requests: network-first with cached shell fallback
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put('/', clone)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Same-origin static assets: stale-while-revalidate
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(event.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const title = String(formData.get('title') || '').trim();
    const text = String(formData.get('text') || '').trim();
    const url = String(formData.get('url') || '').trim();
    const rawFiles = formData.getAll('files').filter((f) => f && typeof f !== 'string' && f.size > 0);

    const cache = await caches.open(SHARE_CACHE);

    // Clear any stale shared entries first
    const existingKeys = await cache.keys();
    await Promise.all(existingKeys.map((k) => cache.delete(k)));

    const fileMeta = [];
    for (let i = 0; i < rawFiles.length; i++) {
      const f = rawFiles[i];
      const key = `/__ds_shared_file_${i}`;
      await cache.put(
        key,
        new Response(f, {
          headers: {
            'Content-Type': f.type || 'application/octet-stream',
            'X-DS-Filename': encodeURIComponent(f.name || `shared_${i}`),
          },
        })
      );
      fileMeta.push({
        key,
        name: f.name || `shared_${i}`,
        type: f.type || 'application/octet-stream',
        size: f.size,
      });
    }

    const payload = JSON.stringify({
      title,
      text,
      url,
      files: fileMeta,
      sharedAt: Date.now(),
    });
    await cache.put(
      '/__ds_shared_meta',
      new Response(payload, { headers: { 'Content-Type': 'application/json' } })
    );

    return Response.redirect('/?shared=1', 303);
  } catch {
    return Response.redirect('/?shared=0', 303);
  }
}
