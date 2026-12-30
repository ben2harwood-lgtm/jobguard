import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { StageInvoiceError, VatGateError } from "@jobguard/api/workspace";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

// Q149, V2 only. A job's stage and deposit invoices: issue one exact K5B-1 draft as a VAT invoice, record or reverse a
// receipt, and read the final invoice less the stage invoices already issued. Builder-only.
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1";
function failure(error: unknown) {
  if (error instanceof VatGateError) {
    if (error.code === "VAT_GATE_EDITOR_REQUIRED") return reply({ code: error.code }, 403);
    if (error.code === "VAT_CHECKLIST_INVALID") return reply({ code: error.code }, 400);
    return reply({ code: error.code, ...(error.reason ? { reason: error.reason } : {}) }, 409);
  }
  // PILOT-INVOICE (pilot only): a detail the invoice needs is missing; nothing was issued.
  const pilot = error as { code?: unknown; reason?: unknown } | null;
  if (pilot?.code === "PILOT_INVOICE_DETAILS_MISSING") return reply({ code: pilot.code, reason: pilot.reason }, 409);
  if (error instanceof StageInvoiceError) return reply({ code: error.code }, error.code === "STAGE_INVOICE_INVALID" ? 400 : 409);
  return practiceFailure(error) ?? reply({ code: "STAGE_INVOICES_UNAVAILABLE" }, 503);
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  try { return reply(await (await workspaceApplication()).stageInvoices.read((await params).id)); }
  catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return reply({ code: "STAGE_INVOICE_INVALID" }, 400);
  try { return reply(await (await workspaceApplication()).stageInvoices.command((await params).id, body)); }
  catch (error) { return failure(error); }
}
