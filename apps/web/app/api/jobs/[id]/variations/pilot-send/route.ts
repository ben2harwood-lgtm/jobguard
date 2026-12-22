import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { v2FeatureMode } from "@jobguard/core";
import { PilotExtraSendApplication, pilotQuoteSendFailure } from "@jobguard/api/workspace";
import { identityApplication } from "../../../../../lib/identity-server";
import { enforcePracticePair } from "../../../../../lib/linked-practice-entry";
import { syntheticPool } from "../../../../../lib/synthetic-server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const closed = () => NextResponse.json({ code: "PILOT_SEND_UNAVAILABLE" }, { status: 403, headers });

/** CW-47 extras send (V2 pilot): GET lists the job's extra links and, for ?extra=<id>, who it goes to and the exact email; POST is the builder's one tap for one extra revision; DELETE withdraws the one link it names. */
async function application(request: Request | null) {
  const identity = identityApplication();
  if (request && request.headers.get("origin") !== identity.allowedOrigin) throw Object.assign(new Error("CUSTOMER_REFUSED"), { code: "CUSTOMER_REFUSED" });
  const sessionId = (await cookies()).get("jg_session")?.value;
  // V2-PAIR-1: the linked practice session must carry its exact browser pairing before it can send.
  await enforcePracticePair(syntheticPool(), sessionId);
  return new PilotExtraSendApplication(syntheticPool(), sessionId, { origin: identity.allowedOrigin, digest: value => identity.provider.digest(value) });
}
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (v2FeatureMode(process.env) !== "pilot") return closed();
  try { return NextResponse.json(await (await application(null)).view((await params).id, new URL(request.url).searchParams.get("extra")), { headers }); }
  catch (error) { const failure = pilotQuoteSendFailure(error); return NextResponse.json({ code: failure.code }, { status: failure.status, headers }); }
}
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (v2FeatureMode(process.env) !== "pilot") return closed();
  try {
    const body = await request.json().catch(() => null);
    return NextResponse.json(await (await application(request)).send((await params).id, body), { headers });
  } catch (error) { const failure = pilotQuoteSendFailure(error); return NextResponse.json({ code: failure.code }, { status: failure.status, headers }); }
}
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (v2FeatureMode(process.env) !== "pilot") return closed();
  try {
    const body = await request.json().catch(() => null);
    return NextResponse.json(await (await application(request)).withdraw((await params).id, body), { headers });
  }
  catch (error) { const failure = pilotQuoteSendFailure(error); return NextResponse.json({ code: failure.code }, { status: failure.status, headers }); }
}
