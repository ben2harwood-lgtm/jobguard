import { JobWorkStateError } from "@jobguard/core";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { pageSessionRefusal } from "../../../../lib/page-session";
import { isRouteValidationError } from "../../../../lib/route-error-code";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

// The variation service and legacy workspace expose some refusals as plain Errors.
// Only these public codes may reach the phone, which treats 400/409 as permanent.
const refusals = new Set([
  "INVALID_VARIATION_COMMAND", "INVALID_BUILDER_CAPTURE", "COMMAND_CONFLICT",
  "VARIATION_NOT_FOUND", "VARIATION_COMMAND_CONFLICT", "VARIATION_REVISION_CONFLICT",
  "VARIATION_LOCKED_BY_FINAL_ACCOUNT", "VARIATION_WITHDRAWN_BY_CHOICE", "CATCH_PRICE_LOCKED",
  "ACTIVATION_REQUIRED", "SCOPE_REQUIRED", "CUSTOMER_EVIDENCE_REQUIRED",
  "HUMAN_CONFIRMED_PRICE_REQUIRED", "APPROVAL_IDEMPOTENCY_CONFLICT",
  "EXACT_PRICED_REVISION_REQUIRED", "EXACT_CURRENT_PRICED_REVISION_REQUIRED",
  "STALE_REVISION", "IDEMPOTENCY_CONFLICT", "CURRENT_REVISION_REQUIRED", "BASELINE_REQUIRED",
  "CREDIT_EXCEEDS_INVOICE", "JOB_NOT_FOUND", "JOB_NOT_LIVE", "DECISION_NOT_FOUND",
  "FORBIDDEN", "INVALID_COMMAND", "NOT_FOUND", "CONFLICT", "QUOTE_CHANGED",
  "ALREADY_LOCKED", "SOURCE_CHANGED",
]);

async function failure(error: unknown, method: "GET" | "POST") {
  if (error instanceof JobWorkStateError) {
    const work = (await workspaceApplication()).workState.failure(error);
    if (work) return NextResponse.json(work.body, { status: work.status, headers: { "Cache-Control": "no-store" } });
  }
  const denied = practiceFailure(error);
  if (denied) return denied;
  if (isRouteValidationError(error)) return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 400 });
  const code = error instanceof Error ? error.message : null;
  if (!code || !refusals.has(code)) {
    return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const conflict = method === "POST" && (code === "VARIATION_REVISION_CONFLICT" || code.includes("CURRENT"));
  return NextResponse.json({ code }, { status: conflict ? 409 : 400 });
}

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  }
  try {
    return NextResponse.json(await (await workspaceApplication()).variation.get((await params).id));
  } catch (error) {
    return failure(error, "GET");
  }
}

export async function POST(request: Request, { params }: Context) {
  const session = (await cookies()).get("jg_session")?.value;
  const deniedSession = pageSessionRefusal(request, session);
  if (deniedSession) return deniedSession;
  const body = await request.json();
  if (!hasSyntheticSession(session)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try {
    return NextResponse.json(await (await workspaceApplication()).variation.command((await params).id, body));
  } catch (error) {
    return failure(error, "POST");
  }
}
