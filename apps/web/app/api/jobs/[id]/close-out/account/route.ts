import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { hasSyntheticSession, practiceFailure } from "../../../../../lib/synthetic-server";
import { routeErrorCode } from "../../../../../lib/route-error-code";

// Q74 V2-G6A: V2's close-out of the account. Each command is main's own final-account, proof statement, terms,
// disposition, lock, Final Check request or lock-bound invoice method, reached with V2's authority.
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
type RouteContext = { params: Promise<{ id: string }> };
const conflict = /PILOT_INVOICE_NOT_YET|PILOT_INVOICE_DETAILS_MISSING|ALREADY_LOCKED|IDEMPOTENCY|STALE|SOURCE_CHANGED|UPLOADS_IN_PROGRESS|COMMAND_CONFLICT|V2_STAGE_DRAFT_OPEN|FINAL_CHECK_NOT_COMPLETE|FINAL_ACCOUNT_LOCK_REQUIRED|^VAT_(?!CHECKLIST_INVALID|CHECKLIST_REQUIRED|REGISTRATION_INVALID)/u;
const authenticated = async () => hasSyntheticSession((await cookies()).get("jg_session")?.value);
async function invoke(run: () => Promise<unknown>) {
  if (!await authenticated()) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
  try { return NextResponse.json(await run(), { headers }); }
  catch (error) {
    const denied = practiceFailure(error);
    if (denied) return denied;
    const code = routeErrorCode(error, "CLOSE_OUT_COMMAND_INVALID");
    const existingLockId = error !== null && typeof error === "object" && "existingLockId" in error ? error.existingLockId : undefined;
    if (code === "FORBIDDEN" || code === "FINAL_CHECK_FORBIDDEN" || code === "WORK_PLAN_EDITOR_REQUIRED" || code === "VAT_GATE_EDITOR_REQUIRED") return NextResponse.json({ code }, { status: 403, headers });
    if (code === "NOT_FOUND") return NextResponse.json({ code }, { status: 404, headers });
    if (!/^[A-Z][A-Z0-9_]{2,80}$/u.test(code)) return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers });
    // Q133: a VAT gate refusal carries its plain reason for the builder.
    const reason = error !== null && typeof error === "object" && "reason" in error && typeof error.reason === "string" ? error.reason : undefined;
    return NextResponse.json({ code, ...(existingLockId ? { existingLockId } : {}), ...(reason ? { reason } : {}) },
      { status: conflict.test(code) ? 409 : 400, headers });
  }
}
export async function GET(_request: Request, { params }: RouteContext) {
  return invoke(async () => (await workspaceApplication()).closeOut.read((await params).id));
}
export async function POST(request: Request, { params }: RouteContext) {
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ code: "CLOSE_OUT_COMMAND_INVALID" }, { status: 400, headers }); }
  return invoke(async () => (await workspaceApplication()).closeOut.command((await params).id, raw));
}
