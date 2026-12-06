import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authenticatePracticeSession, PracticeSentRepository } from "@jobguard/db";
import { enforcePracticePair } from "../../lib/linked-practice-entry";
import { samePageSession } from "../../lib/page-session";
import { practiceFailure, syntheticPool, syntheticWorkspace } from "../../lib/synthetic-server";
import { tenantIdV1 } from "../../lib/contracts";

const headers = { "Cache-Control": "no-store" };

/** V2-SQ-A: this practice firm's "sent" items, newest first. Read only; nothing here sends anything. */
export async function GET(request: Request) {
  try {
    const pool = syntheticPool();
    const sessionId = (await cookies()).get("jg_session")?.value;
    // V2-PAIR-1: a linked practice session must carry its exact browser pairing.
    await enforcePracticePair(pool, sessionId);
    const { context, digest } = await authenticatePracticeSession(pool, sessionId);
    // The page must still be the session it was loaded under: after an account switch in another tab the cookie names
    // a different account, and its Sent rows must never appear under the old page. Checked before anything is read.
    if (!samePageSession(request, sessionId)) return NextResponse.json({ code: "SESSION_CHANGED" }, { status: 409, headers });
    // The page names the workspace it shows. A session can hold several (the shared example has an empty second one);
    // its practice sends live only in its own tenant, so any other workspace it belongs to has nothing sent, and one it
    // does not belong to is refused. Never the default tenant's rows under another workspace's name.
    const requested = tenantIdV1.safeParse(new URL(request.url).searchParams.get("tenantId"));
    if (!requested.success) return NextResponse.json({ code: "TENANT_FORBIDDEN" }, { status: 403, headers });
    if (requested.data !== context.tenantId) {
      const { tenants } = await syntheticWorkspace();
      if (!tenants.some(tenant => tenant.id === requested.data)) return NextResponse.json({ code: "TENANT_FORBIDDEN" }, { status: 403, headers });
      return NextResponse.json({ tenantId: requested.data, items: [] }, { headers });
    }
    // Only this session's own jobs: a shared practice tenant holds other sessions' jobs.
    return NextResponse.json({ tenantId: context.tenantId, items: await new PracticeSentRepository(pool).list(context, digest) }, { headers });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "UNAUTHENTICATED" || (error instanceof Error && error.message === "UNAUTHENTICATED")) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
    return practiceFailure(error) ?? NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers });
  }
}
