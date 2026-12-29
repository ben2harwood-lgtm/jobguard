import { customWorkPlanTaskKey, WorkPlanError, type WorkPlan } from "@jobguard/db";
import { NextResponse } from "next/server";
import { practiceFailure } from "../../../../../lib/synthetic-server";
import type { workspaceApplication } from "../../../../../lib/workspace-server";

type Quote = Awaited<ReturnType<typeof workspaceApplication>>["quote"];

// The Plan card's JSON for a made plan, shared by the read (GET) and "Make the plan" (POST make).
export async function planResponse(jobId: string, plan: WorkPlan, quote: Quote) {
  const { state, tasks, unplanned, quoteRevisionId, version, changes, scopeItems, templateKey, extrasNotPlanned } = plan;
  // An edit to an approved extra must name the approved revision this plan was read from.
  const variationRevisions = Object.fromEntries(scopeItems.flatMap(item =>
    item.variationRevisionId ? [[item.scopeItemId, item.variationRevisionId]] : []));
  let acceptanceCancelled = false;
  if (state === "accepted") {
    const acceptance = await quote.acceptanceView(jobId);
    const lastAcceptance = acceptance.events.findLast(event => event.kind === "accepted" || event.kind === "acceptance_cancelled");
    acceptanceCancelled = !acceptance.activeAcceptance && lastAcceptance?.kind === "acceptance_cancelled";
  }
  // CW-06: the plan makes one set of tasks per quote line, so the card names the line each task is for.
  const lines = Object.fromEntries(scopeItems.flatMap(item => item.description ? [[item.scopeItemId, item.description]] : []));
  return { planMade: true, state, tasks, lines, unplanned: unplanned.map(item => ({ ...item, key: customWorkPlanTaskKey })),
    quoteRevisionId, version, changes, acceptanceCancelled, variationRevisions, templateKey,
    // Approved extras the plan can't place (a zero-value extra, or one that became an omission), so the card can say why.
    extrasNotPlanned };
}

export function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
}

export function planFailure(error: unknown) {
  if (error instanceof WorkPlanError) {
    const { code } = error;
    if (code === "QUOTE_REVISION_NOT_FOUND") return failure(code, 404);
    if (code === "WORK_PLAN_VERSION_CONFLICT" || code === "WORK_PLAN_COMMAND_CONFLICT") return failure(code, 409);
    if (code === "WORK_PLAN_EDITOR_REQUIRED") return failure(code, 403);
    if (code === "WORK_PLAN_INVALID_EDIT") return failure(code, 400);
  }
  return practiceFailure(error) ?? failure("WORK_PLAN_UNAVAILABLE", 503);
}
