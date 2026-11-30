import { SiteProgressError } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { hasSyntheticSession, practiceFailure } from "../../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { workspaceApplication } from "../../../../../lib/workspace-server";

export const dynamic = "force-dynamic";
type Route = { params: Promise<{ id: string }> };
const headers = { "Cache-Control": "no-store" };

function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<SiteProgressError["code"], number> = {
  SITE_PROGRESS_INVALID: 400, SITE_PROGRESS_NOT_FOUND: 404, SITE_PROGRESS_JOB_NOT_LIVE: 409,
  SITE_PROGRESS_PROOF_REQUIRED: 409, SITE_PROGRESS_REVISION_CONFLICT: 409, SITE_PROGRESS_EDITOR_REQUIRED: 403,
};

function refusal(error: unknown) {
  if (error instanceof SiteProgressError) {
    return failure(error.code === "SITE_PROGRESS_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  return practiceFailure(error) ?? failure("SITE_PROGRESS_UNAVAILABLE", 503);
}

async function signedIn() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  return null;
}

// V2-C5 (H1 B8), V2 only: each scope item's site work, and whether all of it is done (the handover needs that).
export async function GET(_request: Request, { params }: Route) {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    return NextResponse.json(await (await workspaceApplication()).siteProgress.view((await params).id), { headers });
  } catch (error) {
    return refusal(error);
  }
}

// Mark one scope item's site work done. The body is the strict v2-site-progress-command.v1.
export async function POST(request: Request, { params }: Route) {
  const refused = await signedIn();
  if (refused) return refused;
  // Rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("SITE_PROGRESS_INVALID", 400); }
  try {
    return NextResponse.json(await (await workspaceApplication()).siteProgress.markDone((await params).id, body), { headers });
  } catch (error) {
    return refusal(error);
  }
}
