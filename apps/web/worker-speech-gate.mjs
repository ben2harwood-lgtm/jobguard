// V2-SQ-P: refuse an oversized or unsized speech upload at the Worker door, before OpenNext reads the body into memory.
// The route repeats the check while reading; this gate only looks at the declared length (the runtime ends the body there).
export const SPEECH_PATH = "/api/speech/transcribe";
export const SPEECH_MAX_BYTES = 2 * 1024 * 1024;

/** A refusal Response for a speech upload that must not be read, or null to pass the request on unchanged. */
export function speechUploadRefusal(request) {
  if (new URL(request.url).pathname !== SPEECH_PATH) return null;
  if (request.method === "GET" || request.method === "HEAD") return null;
  // Any other method would have its body read by OpenNext before Next could refuse it.
  if (request.method !== "POST") return gateAnswer(405, "METHOD_NOT_ALLOWED");
  const declared = request.headers.get("content-length");
  if (declared === null || !/^\d{1,10}$/u.test(declared)) return gateAnswer(411, "LENGTH_REQUIRED");
  if (Number(declared) > SPEECH_MAX_BYTES) return gateAnswer(413, "CLIP_TOO_LARGE");
  return null;
}
const gateAnswer = (status, code) => new Response(JSON.stringify({ code, fallback: true }), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
