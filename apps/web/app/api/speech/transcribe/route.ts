import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { authenticatePracticeSession } from "@jobguard/db";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { practiceFailure, syntheticPool } from "../../../lib/synthetic-server";
import { hostedSpeechEnabled, hostedSpeechStatus, transcribeClip, type AiBinding, type SpeechAnswer } from "../../../lib/hosted-speech-server";
import { remoteQuota, type SpeechQuota } from "../../../lib/speech-quota";

const headers = { "Cache-Control": "no-store" };

type Bindings = { ai: AiBinding | null; quota: SpeechQuota | null };
// The Workers AI binding and the shared quota exist only inside the Cloudflare Worker; anywhere else hosted speech
// reports unavailable. Both are required: without the quota nothing is sent.
async function bindings(): Promise<Bindings> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const env = (await getCloudflareContext({ async: true })).env as { AI?: AiBinding; SPEECH_QUOTA?: { fetch(input: string, init?: RequestInit): Promise<Response> } };
    return {
      ai: env.AI && typeof env.AI.run === "function" ? env.AI : null,
      quota: env.SPEECH_QUOTA && typeof env.SPEECH_QUOTA.fetch === "function" ? remoteQuota(env.SPEECH_QUOTA) : null,
    };
  } catch { return localRelay(); }
}

// PREVIEW ONLY (Tommy preview, never merged): the local V2 stack has no Workers bindings, so it reaches Workers AI and
// the shared quota through a loopback relay (tools/tommy-preview/relay.mjs), which forwards to the preview's front Worker.
function localRelay(): Bindings {
  const port = process.env.JOBGUARD_LOCAL_V2 === "1" ? process.env.JOBGUARD_SPEECH_RELAY_PORT : undefined;
  if (!port || !/^\d{4,5}$/u.test(port)) return { ai: null, quota: null };
  const base = `http://127.0.0.1:${port}`;
  const ai: AiBinding = {
    async run(model, input) {
      const { audio, ...params } = input as { audio?: unknown } & Record<string, unknown>;
      let body: Record<string, unknown> = { model, input: input };
      if (audio && typeof audio === "object" && "body" in audio) {
        const clip = audio as { body: ReadableStream<Uint8Array>; contentType?: string };
        const bytes = new Uint8Array(await new Response(clip.body).arrayBuffer());
        body = { model, input: params, audio: { b64: Buffer.from(bytes).toString("base64"), contentType: clip.contentType } };
      }
      const response = await fetch(`${base}/ai`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`relay ${response.status}`);
      return response.json();
    },
  };
  const quota = remoteQuota({ fetch: (_input, init) => fetch(`${base}/quota`, init) });
  return { ai, quota };
}

/** The persisted practice session (and linked pairing) must be valid; its server digest is the hourly quota key. */
async function practicePrincipal(): Promise<string | SpeechAnswer> {
  const token = (await cookies()).get("jg_session")?.value;
  try {
    const auth = await authenticatePracticeSession(syntheticPool(), token);
    await enforcePracticePair(syntheticPool(), token);
    return auth.digest;
  } catch (error) {
    const denied = practiceFailure(error);
    return { status: denied?.status ?? 503, body: { code: denied ? "UNAUTHENTICATED" : "DATABASE_UNAVAILABLE", fallback: true } };
  }
}

/** Reads the body in pieces and stops as soon as it passes the cap, so an oversized upload is never held whole. */
async function readLimited(request: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); parts.length = 0; return "too_large"; }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
}

export async function GET() {
  const enabled = hostedSpeechEnabled(process.env);
  // Offer recording only to a verified session that still has clips left this hour.
  const principal = enabled ? await practicePrincipal() : null;
  const found = enabled ? await bindings() : { ai: null, quota: null };
  const answer = await hostedSpeechStatus(process.env, found.ai, found.quota, typeof principal === "string" ? principal : null);
  return NextResponse.json(answer.body, { status: answer.status, headers });
}

export async function POST(request: Request) {
  // Whatever fails below, the screen gets a JSON answer with a code it can show, never a bare error page.
  try { return await transcribe(request); }
  catch { return NextResponse.json({ code: "SPEECH_FAILED", fallback: true }, { status: 500, headers }); }
}

async function transcribe(request: Request) {
  const env = process.env;
  const found = hostedSpeechEnabled(env) ? await bindings() : { ai: null, quota: null };
  const answer = await transcribeClip({
    env, ai: found.ai, quota: found.quota, checkedOrigin: isTrustedBrowserOrigin(request),
    contentType: request.headers.get("content-type"), declaredSeconds: request.headers.get("x-clip-seconds"),
    contentLength: request.headers.get("content-length"), search: new URL(request.url).search,
    authenticate: practicePrincipal, readBody: maxBytes => readLimited(request, maxBytes), cancelled: () => request.signal.aborted,
  });
  return NextResponse.json(answer.body, { status: answer.status, headers });
}
