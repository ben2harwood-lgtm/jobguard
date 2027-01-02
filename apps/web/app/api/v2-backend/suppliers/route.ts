import { AuthError } from "@jobguard/api/identity";
import { SupplierError, type SupplierCommand } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { workspaceApplication } from "../../../lib/workspace-server";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<SupplierError["code"], number> = {
  SUPPLIER_INVALID: 400, SUPPLIER_VERSION_CONFLICT: 409, SUPPLIER_COMMAND_CONFLICT: 409,
  SUPPLIER_EDITOR_REQUIRED: 403,
};

function refusal(error: unknown) {
  if (error instanceof SupplierError) {
    return failure(error.code === "SUPPLIER_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  if (error instanceof AuthError) {
    return error.code === "UNAUTHENTICATED" ? failure("UNAUTHENTICATED", 401) : failure("FORBIDDEN", 403);
  }
  return practiceFailure(error) ?? failure("SUPPLIER_UNAVAILABLE", 503);
}

// A linked practice session must also carry its exact browser pairing, before any read or write.
async function signedIn() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return failure("UNAUTHENTICATED", 401);
  try {
    await enforcePracticePair(syntheticPool(), sessionId);
  } catch (error) {
    return refusal(error);
  }
  return null;
}

// Q146 DF-15, V2 only. The signed-in firm's suppliers (the current revision of each, removed ones left out).
// Row security keeps every other firm's suppliers out of the list.
export async function GET() {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    const suppliers = await (await workspaceApplication()).suppliers.list({ version: "supplier-query.v1" });
    return NextResponse.json({ suppliers }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One supplier.v1 command, passed to SupplierApplication.record unchanged: a commandId
// replays, expectedRevision guards a correction or removal, and the .invalid order email rule applies.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  // Rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("SUPPLIER_INVALID", 400); }
  try {
    const supplier = await (await workspaceApplication()).suppliers.record(body as SupplierCommand);
    return NextResponse.json(supplier, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
