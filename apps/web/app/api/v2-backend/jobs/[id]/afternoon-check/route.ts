import { afternoonCheckSwapV1 } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { hasSyntheticSession } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, planFailure } from "../work-plan/plan-response";

type Route = { params: Promise<{ id: string }> };

// V2-E4, V2 only. The afternoon check: each task planned for the next workday is ready, blocked or
// waiting, with reasons and at most one proposed same-crew swap. GET writes nothing.
export async function GET(_request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  try {
    const check = await (await workspaceApplication()).afternoonCheck.read((await params).id);
    return NextResponse.json(check, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return planFailure(error);
  }
}

// Swap applies the proposal as two ordinary work-plan edits with the plan version the builder saw.
export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const input = afternoonCheckSwapV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("WORK_PLAN_INVALID_EDIT", 400);
  try {
    const receipts = await (await workspaceApplication()).afternoonCheck.applySwap((await params).id, input.data);
    return NextResponse.json({ receipts }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return planFailure(error);
  }
}
