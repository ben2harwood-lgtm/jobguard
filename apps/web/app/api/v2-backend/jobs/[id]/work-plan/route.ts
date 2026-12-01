import { workPlanEditV1 } from "@jobguard/api/workspace";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, planFailure, planResponse } from "./plan-response";

type Route = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  try {
    const { id } = await params;
    const { workPlan, quote } = await workspaceApplication();
    // V2-C9: reading never makes the plan. Until "Make the plan" is pressed the card shows planMade: false.
    const plan = await workPlan.view(id, { version: "work-plan-query.v1" });
    if (!plan) return NextResponse.json({ planMade: false }, { headers: { "Cache-Control": "no-store" } });
    return NextResponse.json(await planResponse(id, plan, quote), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return planFailure(error);
  }
}

export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const input = workPlanEditV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("WORK_PLAN_INVALID_EDIT", 400);
  try {
    const { workPlan } = await workspaceApplication();
    return NextResponse.json(await workPlan.edit((await params).id, input.data));
  } catch (error) {
    return planFailure(error);
  }
}
