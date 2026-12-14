import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { samePageSession } from "../../../../lib/page-session";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, signedIn } from "../crew-access";

export const dynamic = "force-dynamic";

// V2-DF-3, V2 only. A pasted or CSV crew list. crew-import-preview.v1 shows what would be added and which rows are
// left open, and writes nothing; crew-import.v1 adds the readable rows in one go, and its commandId replays.
// The rows go into the firm the page was loaded for: the check and the add must both send the page's own session
// binding (see /api/session), so signing in as another firm in a second tab, before or after the check, is refused.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  if (!samePageSession(request, (await cookies()).get("jg_session")?.value)) return failure("CREW_IMPORT_SESSION_CHANGED", 409);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CREW_IMPORT_INVALID", 400); }
  try {
    const { crewContacts } = await workspaceApplication();
    const preview = (body as { version?: unknown } | null)?.version === "crew-import-preview.v1";
    const result = preview ? await crewContacts.previewImport(body) : await crewContacts.confirmImport(body);
    return NextResponse.json(result, { status: preview ? 200 : 201, headers });
  } catch (error) {
    return refusal(error, "CREW_IMPORT_UNAVAILABLE");
  }
}
