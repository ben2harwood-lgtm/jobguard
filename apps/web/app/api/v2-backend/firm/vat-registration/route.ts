import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { v2FeatureMode } from "@jobguard/core";
import { VatGateError, vatRegistrationV1 } from "@jobguard/api/workspace";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

// Q133, V2 only. The firm's VAT registration (registered, and its GB number), which the V2 invoice issue gate needs.
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1";
function failure(error: unknown) {
  if (error instanceof VatGateError) return reply({ code: error.code },
    error.code === "VAT_GATE_EDITOR_REQUIRED" ? 403 : error.code.endsWith("CONFLICT") ? 409 : 400);
  return practiceFailure(error) ?? reply({ code: "VAT_REGISTRATION_UNAVAILABLE" }, 503);
}

export async function GET() {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  // PILOT-INVOICE: the issue panel asks for the billing address only in the pilot.
  try { return reply({ registration: await (await workspaceApplication()).vatRegistration.read(),
    ...(v2FeatureMode(process.env) === "pilot" ? { pilot: true } : {}) }); }
  catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return reply({ code: "UNAUTHENTICATED" }, 401);
  const command = vatRegistrationV1.safeParse(await request.json().catch(() => null));
  if (!command.success) return reply({ code: "VAT_REGISTRATION_INVALID" }, 400);
  try { return reply({ registration: await (await workspaceApplication()).vatRegistration.record(command.data) }); }
  catch (error) { return failure(error); }
}
