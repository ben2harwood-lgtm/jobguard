import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { hostedSpeechStatus, transcribeClip, type AiBinding } from "../../../lib/hosted-speech-server";

const headers = { "Cache-Control": "no-store" };

// The Workers AI binding exists only inside the Cloudflare Worker; anywhere else hosted speech reports unavailable.
async function aiBinding(): Promise<AiBinding | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const ai = ((await getCloudflareContext({ async: true })).env as { AI?: AiBinding }).AI;
    return ai && typeof ai.run === "function" ? ai : null;
  } catch { return null; }
}

/** An opaque key for the hourly clip limit, derived from the practice session cookie; the cookie itself is not kept. */
async function sessionKey(request: Request): Promise<string> {
  const cookie = request.headers.get("cookie") ?? "";
  const token = /(?:^|;\s*)(?:jg_session|jobguard_session)=([^;]+)/u.exec(cookie)?.[1] ?? "no-session";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest).slice(0, 12)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function GET() {
  const answer = hostedSpeechStatus(process.env, process.env.JOBGUARD_ENV === "synthetic_demo" ? await aiBinding() : null);
  return NextResponse.json(answer.body, { status: answer.status, headers });
}

export async function POST(request: Request) {
  const env = process.env, practice = env.JOBGUARD_ENV === "synthetic_demo";
  const answer = await transcribeClip({
    env, ai: practice ? await aiBinding() : null, checkedOrigin: isTrustedBrowserOrigin(request),
    contentType: request.headers.get("content-type"), declaredSeconds: request.headers.get("x-clip-seconds"),
    contentLength: request.headers.get("content-length"), search: new URL(request.url).search,
    sessionKey: await sessionKey(request), readBody: () => request.arrayBuffer(),
  });
  return NextResponse.json(answer.body, { status: answer.status, headers });
}
