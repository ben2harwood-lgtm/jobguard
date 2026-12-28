import { TaskProgressError, taskProgressCommandV1 } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { hasSyntheticSession, practiceFailure } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure } from "../work-plan/plan-response";

type Route = { params: Promise<{ id: string }> };

function progressFailure(error: unknown) {
  if (error instanceof TaskProgressError) {
    const { code } = error;
    if (code === "TASK_PROGRESS_INVALID_COMMAND") return failure(code, 400);
    if (code === "TASK_PROGRESS_EDITOR_REQUIRED") return failure(code, 403);
    return failure(code, 409);
  }
  return practiceFailure(error) ?? failure("TASK_PROGRESS_UNAVAILABLE", 503);
}

// V2-F1, V2 only. Every Done, Blocked or Changed record on the job's planned tasks. GET writes nothing.
export async function GET(_request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  try {
    const view = await (await workspaceApplication()).taskProgress.read((await params).id);
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return progressFailure(error);
  }
}

// Records one observation against the plan revision and progress version the builder saw.
export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const input = taskProgressCommandV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("TASK_PROGRESS_INVALID_COMMAND", 400);
  try {
    const saved = await (await workspaceApplication()).taskProgress.record((await params).id, input.data);
    return NextResponse.json(saved, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return progressFailure(error);
  }
}
