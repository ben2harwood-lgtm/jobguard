import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { authenticatePracticeSession } from "@jobguard/db";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { practiceFailure, syntheticPool } from "../../../lib/synthetic-server";
import { hostedSpeechEnabled, hostedSpeechStatus, transcribeClip, type AiBinding, type SpeechAnswer } from "../../../lib/hosted-speech-server";

const headers = { "Cache-Control": "no-store" };

// The Workers AI binding exists only inside the Cloudflare Worker; anywhere else hosted speech reports unavailable.
async function aiBinding(): Promise<AiBinding | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const ai = ((await getCloudflareContext({ async: true })).env as { AI?: AiBinding }).AI;
    return ai && typeof ai.run === "function" ? ai : null;
  } catch { return null; }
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
  const answer = hostedSpeechStatus(process.env, enabled ? await aiBinding() : null, typeof principal === "string" ? principal : null);
  return NextResponse.json(answer.body, { status: answer.status, headers });
}

export async function POST(request: Request) {
  const env = process.env;
  const answer = await transcribeClip({
    env, ai: hostedSpeechEnabled(env) ? await aiBinding() : null, checkedOrigin: isTrustedBrowserOrigin(request),
    contentType: request.headers.get("content-type"), declaredSeconds: request.headers.get("x-clip-seconds"),
    contentLength: request.headers.get("content-length"), search: new URL(request.url).search,
    authenticate: practicePrincipal, readBody: maxBytes => readLimited(request, maxBytes), cancelled: () => request.signal.aborted,
  });
  return NextResponse.json(answer.body, { status: answer.status, headers });
}
