import { AuthError } from "@jobguard/api/identity";
import { AccountsExportError } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function failure(code: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ code, ...extra }, { status, headers });
}

function refusal(error: unknown) {
  if (error instanceof AccountsExportError) {
    if (error.code === "ACCOUNTS_EXPORT_BUILDER_REQUIRED") return failure("FORBIDDEN", 403);
    return failure(error.code, 400, error.limit === undefined ? {} : { limit: error.limit });
  }
  if (error instanceof AuthError) {
    return error.code === "UNAUTHENTICATED" ? failure("UNAUTHENTICATED", 401) : failure("FORBIDDEN", 403);
  }
  return practiceFailure(error) ?? failure("ACCOUNTS_EXPORT_UNAVAILABLE", 503);
}

// V2-DF-11, V2 only. GET ?kind=invoices|payments|bills&format=xero|quickbooks&from=YYYY-MM-DD&to=YYYY-MM-DD returns one
// CSV file of the signed-in firm's own records. Read only: it writes nothing and sends nothing to Xero or QuickBooks.
export async function GET(request: Request) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return failure("UNAUTHENTICATED", 401);
  const params = new URL(request.url).searchParams;
  const query = { version: "accounts-export-query.v1", kind: params.get("kind"), format: params.get("format"),
    from: params.get("from"), to: params.get("to") };
  try {
    // A linked practice session must also carry its exact browser pairing, before any read.
    await enforcePracticePair(syntheticPool(), sessionId);
    const file = await (await workspaceApplication()).accountsExport.export(query);
    return new NextResponse(file.csv, { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file.fileName}"`, "X-Row-Count": String(file.rowCount),
      // Credits a QuickBooks file can't carry, named so the builder enters them by hand. Encoded: numbers are typed text.
      "X-Left-Out": encodeURIComponent(JSON.stringify(file.leftOut)),
      "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return refusal(error);
  }
}
