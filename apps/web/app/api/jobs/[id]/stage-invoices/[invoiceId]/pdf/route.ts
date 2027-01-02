import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { v2FeatureMode } from "@jobguard/core";
import { hasSyntheticSession, practiceFailure } from "../../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../../lib/workspace-server";

// PILOT-INVOICE, pilot only: the plain PDF of one stage or deposit invoice, rendered from the copy frozen when it was
// issued. Rehearsal and practice have no stage PDF, so this answers 404 there.
const fail = (code: string, status: number) => NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; invoiceId: string }> }) {
  if (v2FeatureMode(process.env) !== "pilot") return fail("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return fail("UNAUTHENTICATED", 401);
  try {
    const { id, invoiceId } = await params;
    const pdf = await (await workspaceApplication()).stageInvoices.pdf(id, invoiceId);
    return new NextResponse(pdf, { headers: { "content-type": "application/pdf", "Cache-Control": "no-store" } });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "PILOT_INVOICE_NOT_FOUND" || code === "NOT_FOUND") return fail("NOT_FOUND", 404);
    return practiceFailure(error) ?? fail("STAGE_INVOICE_PDF_UNAVAILABLE", 503);
  }
}
