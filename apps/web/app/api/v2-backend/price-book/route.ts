import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { workspaceApplication } from "../../../lib/workspace-server";
import { failure, headers, refusal, signedIn } from "./shared";

export const dynamic = "force-dynamic";

// V2-Q92-UI. The signed-in firm's current prices: one row per rate, its latest revision, rates taken out left out.
// The workspace enforces V2-PAIR-1 for a linked session before anything is read.
export async function GET() {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    const rates = await (await workspaceApplication()).priceBook.list({ version: "price-book-query.v1" });
    return NextResponse.json({ rates: rates.map(({ actorMembershipId: _actor, ...rate }) => rate) }, { headers });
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
  let body: unknown;
  try { body = await request.json(); } catch { return failure("PRICE_BOOK_INVALID", 400); }
  try {
    const { actorMembershipId: _actor, ...rate } = await (await workspaceApplication()).priceBook.record(body as never);
    return NextResponse.json(rate, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
