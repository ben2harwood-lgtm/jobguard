import { pairingCookie, practiceCookieOptions, practiceSessionMaxAgeSeconds } from "../../lib/linked-practice-entry";
import { practiceFailure } from "../../lib/synthetic-server";
import { issuePracticeSession } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { v2FeatureMode } from "@jobguard/core";
import { pageSessionBinding } from "../../lib/page-session";
import { practiceModeOpen } from "../../lib/practice-mode";
import { syntheticPool, hasSyntheticSession, syntheticWorkspace } from "../../lib/synthetic-server";

export async function GET() {
  // CW-46: the V2 pilot reads its linked practice session too. POST (a new anonymous practice session) stays rehearsal only.
  if (!practiceModeOpen()) return NextResponse.json({code:"UNAUTHENTICATED"},{status:401});
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!sessionId || !hasSyntheticSession(sessionId)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  // CW-46: the pilot has no made-up builder name; the screens greet without one.
  // `pageSession` binds the page to this session: reads like Sent send it back, so a later account switch in another tab is refused.
  try { const workspace = await syntheticWorkspace(); return NextResponse.json({ version: 1, principal: { displayName: v2FeatureMode(process.env) === "pilot" ? "" : workspace.blankCompany ? "Practice builder" : "Alex Builder" }, tenants: workspace.tenants, blankCompany: workspace.blankCompany, linkedCompany: workspace.linkedCompany, pageSession: pageSessionBinding(sessionId) }, { headers: { "Cache-Control": "no-store" } }); }
  catch (practiceError){const denied=practiceFailure(practiceError);if(denied)return denied; return NextResponse.json({ code: "DATABASE_UNAVAILABLE", recoverable: true }, { status: 503 }); }
}
export async function POST(request: Request) {
  if (process.env.JOBGUARD_ENV !== "synthetic_demo") return NextResponse.json({code:"UNAUTHENTICATED"},{status:401});
  let token:string;
  try { token=await issuePracticeSession(syntheticPool()); } catch (practiceError){const denied=practiceFailure(practiceError);if(denied)return denied; return NextResponse.json({ code: "DATABASE_UNAVAILABLE", recoverable: true }, { status: 503 }); }
  const response = NextResponse.json({ ok: true });
  response.cookies.set("jg_session", token, { httpOnly: true, sameSite: "lax", secure: new URL(request.url).protocol === "https:", path: "/", maxAge: practiceSessionMaxAgeSeconds });
  response.cookies.delete("jg_decision_job");
  // Explicit anonymous demo entry replaces the practice credential and its receipt together.
  response.cookies.set(pairingCookie, "", { ...practiceCookieOptions(new URL(request.url).protocol === "https:"), maxAge: 0 });
  return response;
}
