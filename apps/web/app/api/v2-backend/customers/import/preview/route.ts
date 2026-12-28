import { importBody } from "../body";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, headers, refusal, sameSession, signedIn } from "../shared";

export const dynamic = "force-dynamic";

// Q151 V2-DF-6a. What JobGuard reads from a pasted customer list, checked against the firm's own customers. Nothing is
// saved and the text is not kept. Read only for the session the page was loaded under (see shared.ts).
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  const parsed = await importBody(request);
  if ("status" in parsed) return failure(parsed.status === 413 ? "CUSTOMER_IMPORT_TOO_LARGE" : "CUSTOMER_IMPORT_INVALID", parsed.status);
  const body = parsed.value;
  try {
    const preview = await (await workspaceApplication()).customerImport.preview(body);
    return NextResponse.json({ preview }, { headers });
  } catch (error) {
    return refusal(error);
  }
}
