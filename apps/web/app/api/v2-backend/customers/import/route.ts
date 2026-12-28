import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, sameSession, signedIn } from "./shared";

export const dynamic = "force-dynamic";

// Q151 V2-DF-6a. The rows a builder confirmed from the preview (customer-import.v1), added as customers in one go. A row
// the firm already imported adds nothing; a possible existing customer needs the builder's "new customer" first.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CUSTOMER_IMPORT_INVALID", 400); }
  try {
    const result = await (await workspaceApplication()).customerImport.confirm(body as never);
    return NextResponse.json(result, { status: result.added.length ? 201 : 200, headers });
  } catch (error) {
    return refusal(error);
  }
}
