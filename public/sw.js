// Web Share Target only: nothing is cached for offline use.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/share-in') return;
  event.respondWith((async () => {
    const form = await event.request.formData();
    const video = form.get('video');
    // a link or text shared from another app (e.g. QaisyPro TITAN): keep it, the app asks whom to send it to
    if (!video || typeof video === 'string' || !video.size) {
      const parts = ['title', 'text', 'url'].map((k) => String(form.get(k) || '').trim()).filter(Boolean);
      const text = parts.filter((p, i) => !parts.some((o, j) => j !== i && o.includes(p) && (o !== p || j < i))).join('\n');
      return Response.redirect(text ? '/?share_text=' + encodeURIComponent(text.slice(0, 900)) : '/', 303);
    }
    const cache = await caches.open('arena-share-in');
    await cache.put('/share-in-file', new Response(video, { headers: { 'Content-Type': video.type, 'X-File-Name': encodeURIComponent(video.name) } }));
    return Response.redirect('/?shared=1', 303);
  })());
});
