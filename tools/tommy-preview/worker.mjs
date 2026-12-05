// PREVIEW ONLY (Tommy preview, never merged). Front Worker "jobguard-v2-preview" on workers.dev:
// 1. a stable public link that forwards every request to the Mac's V2 stack (ORIGIN = the current quick-tunnel URL);
// 2. the speech relay: the Mac's loopback relay posts /__relay/ai and /__relay/quota here with RELAY_KEY, and this
//    Worker calls Workers AI and the existing shared quota Worker (jobguard-speech-quota), so the free daily cap holds.
const MODELS = new Set(["@cf/deepgram/nova-3", "@cf/openai/whisper-large-v3-turbo"]);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const offline = () => new Response(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>JobGuard preview</title>
<body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1>JobGuard preview is having a rest</h1>
<p>The preview runs on Ben's own computer and it's switched off just now. Try again in a little while, or drop Ben a message.</p></body>`,
  { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "300" } });

function sameKey(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length < 32) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function relay(request, env, path) {
  if (request.method !== "POST" || !sameKey(request.headers.get("x-relay-key"), env.RELAY_KEY)) return json(403, { code: "FORBIDDEN" });
  if (path === "/__relay/quota") {
    return env.SPEECH_QUOTA.fetch("https://speech-quota.internal/op", { method: "POST", headers: { "Content-Type": "application/json" }, body: await request.text() });
  }
  if (path !== "/__relay/ai") return json(404, { code: "NOT_FOUND" });
  const { model, input, audio } = await request.json();
  if (!MODELS.has(model) || !input || typeof input !== "object") return json(400, { code: "BAD_REQUEST" });
  if (audio) {
    const bytes = Uint8Array.from(atob(audio.b64), c => c.charCodeAt(0));
    input.audio = { body: new Blob([bytes], { type: audio.contentType }).stream(), contentType: audio.contentType };
  }
  try { return json(200, await env.AI.run(model, input)); } catch { return json(502, { code: "AI_FAILED" }); }
}

const start = () => new Response(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Try JobGuard</title>
<body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1>Try a spoken quote</h1>
<ol><li>On the next page, type <b>builder@jobguard-v2.invalid</b> as the email.</li>
<li>Pick <b>Sign in to my business</b> and press <b>Request code</b>. The code shows on the screen; type it in and press <b>Verify code</b>.</li>
<li>Go to <b>Jobs</b>, start a new job and press <b>Talk through a quote</b>. Say the job room by room, with prices if you know them.</li></ol>
<p>Everything here is practice data. Nothing is sent to anyone.</p><p><a href="/sign-in" style="font-size:1.2rem">Start &rarr;</a></p></body>`,
  { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/try") return start();
    if (url.pathname.startsWith("/__relay/")) return relay(request, env, url.pathname);
    if (!env.ORIGIN) return offline();
    const origin = new URL(env.ORIGIN);
    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(request.headers);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", "https");
    let response;
    try {
      response = await fetch(target, { method: request.method, headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body, redirect: "manual" });
    } catch { return offline(); }
    if ([502, 503, 530].includes(response.status) && (response.headers.get("server") ?? "").includes("cloudflare") && !(response.headers.get("content-type") ?? "").includes("json")) return offline();
    const location = response.headers.get("location");
    if (location) {
      const out = new Response(response.body, response);
      const moved = new URL(location, target);
      if (moved.host === origin.host) { moved.protocol = url.protocol; moved.host = url.host; }
      out.headers.set("location", moved.href);
      return out;
    }
    return response;
  },
};
