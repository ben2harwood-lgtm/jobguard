import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { syntheticPool } from "../../../lib/synthetic-server";
import { workspaceApplication } from "../../../lib/workspace-server";
import { pageSessionRefusal } from "../../../lib/page-session";
import { failure, headers, refusal, sameSession, sessionBinding, signedIn } from "./shared";

export const dynamic = "force-dynamic";

// V2-Q92-UI. The signed-in firm's current prices: one row per rate, its latest revision, rates taken out left out.
// The workspace enforces V2-PAIR-1 for a linked session before anything is read.
// `session` binds later saves to this session. `canEdit` is false for the unlinked practice firm, which has no editor:
// the screen then hides its editing controls. The price book itself still decides every save (EDITOR_REQUIRED).
export async function GET(request?: Request) {
  const switched = request ? pageSessionRefusal(request, (await cookies()).get("jg_session")?.value) : null;
  if (switched) return switched;
  const refused = await signedIn();
  if (refused) return refused;
  try {
    const rates = await (await workspaceApplication()).priceBook.list({ version: "price-book-query.v1" });
    const sessionId = (await cookies()).get("jg_session")?.value ?? "";
    const canEdit = await enforcePracticePair(syntheticPool(), sessionId);
    return NextResponse.json({ rates: rates.map(({ actorMembershipId: _actor, ...rate }) => rate), session: sessionBinding(sessionId), canEdit },
      { headers });
  } catch (error) {
    return refusal(error);
  }
}

// A new rate, a changed price or taking a rate out: the strict price-book-rate.v1 command, as the next revision.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  // Rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  let body: unknown;
  try { body = await request.json(); } catch { return failure("PRICE_BOOK_INVALID", 400); }
  try {
    const { actorMembershipId: _actor, ...rate } = await (await workspaceApplication()).priceBook.record(body as never);
    return NextResponse.json(rate, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
