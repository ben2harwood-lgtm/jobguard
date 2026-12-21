import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { PilotHelpApplication } from "@jobguard/api/workspace";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../lib/synthetic-server";

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const NO_STORE = { "Cache-Control": "no-store" };

/** FM-M1b: the builder tapped "I need help". Counts it in the pilot; never sends anything and stores no text. */
export async function POST(request: Request) {
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers: NO_STORE });
  const body = await request.json().catch(() => null) as { jobId?: unknown } | null;
  const jobId = typeof body?.jobId === "string" && JOB_ID.test(body.jobId) ? body.jobId : null;
  try {
    return NextResponse.json(await new PilotHelpApplication(syntheticPool(), sessionId).record(jobId), { headers: NO_STORE });
  } catch (error) {
    const denied = practiceFailure(error);
    if (denied) return denied;
    return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers: NO_STORE });
  }
}
