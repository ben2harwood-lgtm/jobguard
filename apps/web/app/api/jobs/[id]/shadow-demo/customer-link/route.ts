import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ShadowDemoGuideApplication, shadowDemoGuideFailure } from "@jobguard/api/workspace";
import { identityApplication } from "../../../../../lib/identity-server";
import { enforcePracticePair } from "../../../../../lib/linked-practice-entry";
import { syntheticPool } from "../../../../../lib/synthetic-server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
// Demo-only (DEMO-J3): the general customer-portal issue route still needs a signed-in identity.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
 if (process.env.JOBGUARD_ENV !== "synthetic_demo") return NextResponse.json({ code: "SYNTHETIC_MODE_REQUIRED" }, { status: 403, headers });
 try {
  const identity = identityApplication();
  if (request.headers.get("origin") !== identity.allowedOrigin) return NextResponse.json({ code: "CUSTOMER_REFUSED" }, { status: 409, headers });
  const body = await request.json().catch(() => null);
  const sessionId = (await cookies()).get("jg_session")?.value;
  // V2-PAIR-1 / Q99: a linked V2 practice session must carry its exact browser pairing before it can issue a link.
  await enforcePracticePair(syntheticPool(), sessionId);
  return NextResponse.json(await new ShadowDemoGuideApplication(syntheticPool(), sessionId)
   .issueCustomerLink((await params).id, body, value => identity.provider.digest(value)), { headers });
 } catch (error) { const failure = shadowDemoGuideFailure(error); return NextResponse.json({ code: failure.code }, { status: failure.status, headers }); }
}
// Q99 round 2, V2 rehearsal only: the builder withdraws every live customer link on this job at once.
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
 if (process.env.JOBGUARD_ENV !== "synthetic_demo") return NextResponse.json({ code: "SYNTHETIC_MODE_REQUIRED" }, { status: 403, headers });
 if (process.env.JOBGUARD_LOCAL_V2 !== "1") return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers });
 try {
  if (request.headers.get("origin") !== identityApplication().allowedOrigin) return NextResponse.json({ code: "CUSTOMER_REFUSED" }, { status: 409, headers });
  const sessionId = (await cookies()).get("jg_session")?.value;
  await enforcePracticePair(syntheticPool(), sessionId);
  return NextResponse.json(await new ShadowDemoGuideApplication(syntheticPool(), sessionId).revokeCustomerLinks((await params).id), { headers });
 } catch (error) { const failure = shadowDemoGuideFailure(error); return NextResponse.json({ code: failure.code }, { status: failure.status, headers }); }
}
