// Never cache private pages, API responses or writes. A disconnected reload gets
// a public holding page only. The signed-in app reopens its own queue on return.
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.mode !== "navigate" || request.method !== "GET" || url.origin !== self.location.origin ||
      !/^\/(today|jobs|more)(\/|$)/u.test(url.pathname)) return;
  event.respondWith(fetch(request).catch(() => new Response(`<!doctype html>
    <html lang="en-GB"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Complete Works</title>
    <main style="font:18px system-ui;color:#113b4b;padding:24px">
    <h1>Complete Works</h1><p>No signal. Anything saved on this phone will send when you have signal.</p>
    <button style="min-height:48px;width:100%;background:#007e8b;color:white;font:inherit;border:none;border-radius:10px" onclick="location.reload()">Try again</button>
    </main><script>addEventListener("online", () => location.reload())</script></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })));
});
