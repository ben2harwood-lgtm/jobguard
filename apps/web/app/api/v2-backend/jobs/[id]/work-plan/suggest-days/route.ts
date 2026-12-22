import { workPlanSuggestDaysV1 } from "@jobguard/api/workspace";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../../contractor/origin";
import { workspaceApplication } from "../../../../../../lib/workspace-server";
import { failure, planFailure, planResponse } from "../plan-response";

type Route = { params: Promise<{ id: string }> };

// CW-23: "Suggest days". Fills the days of the tasks that have none, then answers with the updated plan.
export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const input = workPlanSuggestDaysV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("WORK_PLAN_INVALID_EDIT", 400);
  try {
    const { id } = await params;
    const { workPlan, quote } = await workspaceApplication();
    const { suggested, bankHolidaysChecked, bankHolidaysCheckedThrough } = await workPlan.suggestDays(id, input.data);
    const plan = await workPlan.view(id, { version: "work-plan-query.v1" });
    if (!plan) return failure("WORK_PLAN_VERSION_CONFLICT", 409);
    return NextResponse.json({ suggested, bankHolidaysChecked, bankHolidaysCheckedThrough, plan: await planResponse(id, plan, quote) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return planFailure(error);
  }
}
