import { PracticeJobError } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { samePageSession } from "../../../../../lib/page-session";
import { practiceFailure } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, headers, signedIn } from "../../../price-book/shared";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const statuses: Record<PracticeJobError["code"], number> = {
  PRACTICE_JOB_EDITOR_REQUIRED: 403, PRACTICE_JOB_REFUSED: 404, PRACTICE_JOB_ALREADY_USED: 409,
};

// CW-22 guided first job: marks the job the tour just made as the firm's practice job (migration 2345), so it is never
// sent, linked, accepted or started, and the screens leave it out of the firm's figures.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  if (!samePageSession(request, (await cookies()).get("jg_session")?.value)) return failure("PRACTICE_JOB_SESSION_CHANGED", 409);
  try {
    const result = await (await workspaceApplication()).practiceJobs.mark((await params).id);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof PracticeJobError) {
      return failure(error.code === "PRACTICE_JOB_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code === "PRACTICE_JOB_REFUSED" ? "NOT_FOUND" : error.code, statuses[error.code]);
    }
    return practiceFailure(error) ?? failure("PRACTICE_JOB_UNAVAILABLE", 503);
  }
}
