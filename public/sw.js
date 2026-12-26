// Web Share Target only: nothing is cached for offline use.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/share-in') return;
  event.respondWith((async () => {
    const video = (await event.request.formData()).get('video');
    if (!video || typeof video === 'string' || !video.size) return Response.redirect('/', 303);
    const cache = await caches.open('arena-share-in');
    await cache.put('/share-in-file', new Response(video, { headers: { 'Content-Type': video.type, 'X-File-Name': encodeURIComponent(video.name) } }));
    return Response.redirect('/?shared=1', 303);
  })());
});
