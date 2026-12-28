import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { InvoiceNumberRunError, invoiceNumberRunV1 } from "@jobguard/api/workspace";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

// Q150, V2 only. The firm's invoice number run (prefix and next number), which every V2 invoice takes its number from.
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1";
function failure(error: unknown) {
  if (error instanceof InvoiceNumberRunError) return reply({ code: error.code },
    error.code === "INVOICE_NUMBER_EDITOR_REQUIRED" ? 403 : error.code.endsWith("CONFLICT") || error.code === "PREFIX_UNAVAILABLE" ? 409 : 400);
  return practiceFailure(error) ?? reply({ code: "INVOICE_NUMBER_RUN_UNAVAILABLE" }, 503);
}

export async function GET() {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  try { return reply({ run: await (await workspaceApplication()).invoiceNumberRun.read() }); }
  catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  const command = invoiceNumberRunV1.safeParse(await request.json().catch(() => null));
  if (!command.success) return reply({ code: "INVOICE_NUMBER_RUN_INVALID" }, 400);
  try { return reply({ run: await (await workspaceApplication()).invoiceNumberRun.set(command.data) }); }
  catch (error) { return failure(error); }
}
