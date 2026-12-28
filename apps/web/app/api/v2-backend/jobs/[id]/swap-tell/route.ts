import { SwapTellError, swapTellV1 } from "@jobguard/api/workspace";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, planFailure } from "../work-plan/plan-response";

type Route = { params: Promise<{ id: string }> };

// V2-E6, V2 only. Apply the afternoon check's proposed swap and tell the people it affects: the two plan edits,
// each affected trade's crew brief and one access question to the customer commit together. The command id makes
// a retry return the first outcome without a second brief or question.
export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const input = swapTellV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("WORK_PLAN_INVALID_EDIT", 400);
  try {
    const receipt = await (await workspaceApplication()).swapTell.apply((await params).id, input.data);
    return NextResponse.json(receipt, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SwapTellError) return failure(error.code, 409);
    return planFailure(error);
  }
}
