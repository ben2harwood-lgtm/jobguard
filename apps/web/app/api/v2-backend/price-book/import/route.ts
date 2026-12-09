import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, sameSession, signedIn } from "../shared";

export const dynamic = "force-dynamic";

// V2-Q127. The rows a builder confirmed from a pasted price list, added as new rates in one go (price-book-import.v1).
// The same guards as a single save: V2 and signed in first, then rule 21 origin, then the session that loaded the screen.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  let body: unknown;
  try { body = await request.json(); } catch { return failure("PRICE_BOOK_INVALID", 400); }
  try {
    const added = await (await workspaceApplication()).priceBook.importRates(body as never);
    return NextResponse.json({ rates: added.map(({ actorMembershipId: _actor, ...rate }) => rate) }, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
