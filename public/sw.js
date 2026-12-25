const SHARE_CACHE = 'ds-shared-target-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Capture Android / OS Share Target POST (text, links, screenshots, files)
// and hand them off cleanly to the app via Cache Storage + redirect to /?shared=1
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/share-target' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
  }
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
