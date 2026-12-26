import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authenticatePracticeSession, DoneForYouRepository } from "@jobguard/db";
import { enforcePracticePair } from "../../lib/linked-practice-entry";
import { samePageSession } from "../../lib/page-session";
import { practiceFailure, syntheticPool, syntheticWorkspace } from "../../lib/synthetic-server";
import { tenantIdV1 } from "../../lib/contracts";

const headers = { "Cache-Control": "no-store" };

/**
 * DFY-1: what the app itself did today for this firm's jobs, newest first. Read only. The lines are written by the
 * app's own work (2369); nothing here writes, and no line is made up from anything else.
 */
export async function GET(request: Request) {
  try {
    const pool = syntheticPool();
    const sessionId = (await cookies()).get("jg_session")?.value;
    await enforcePracticePair(pool, sessionId);
    const { context, digest } = await authenticatePracticeSession(pool, sessionId);
    // As Sent: the page must still be the session it was loaded under, checked before anything is read.
    if (!samePageSession(request, sessionId)) return NextResponse.json({ code: "SESSION_CHANGED" }, { status: 409, headers });
    const requested = tenantIdV1.safeParse(new URL(request.url).searchParams.get("tenantId"));
    if (!requested.success) return NextResponse.json({ code: "TENANT_FORBIDDEN" }, { status: 403, headers });
    if (requested.data !== context.tenantId) {
      // Another workspace this session belongs to has none of this session's jobs; one it doesn't belong to is refused.
      const { tenants } = await syntheticWorkspace();
      if (!tenants.some(tenant => tenant.id === requested.data)) return NextResponse.json({ code: "TENANT_FORBIDDEN" }, { status: 403, headers });
      return NextResponse.json({ tenantId: requested.data, items: [] }, { headers });
    }
    return NextResponse.json({ tenantId: context.tenantId, items: await new DoneForYouRepository(pool).today(context, digest) }, { headers });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "UNAUTHENTICATED" || (error instanceof Error && error.message === "UNAUTHENTICATED")) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
    return practiceFailure(error) ?? NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers });
  }
}
