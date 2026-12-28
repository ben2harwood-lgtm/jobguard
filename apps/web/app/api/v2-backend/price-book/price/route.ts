import { PRICE_BOOK_TRADES, priceableLineV1 } from "@jobguard/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, sameSession, signedIn } from "../shared";

export const dynamic = "force-dynamic";

/** Your prices (V2-Q92-UI): up to 50 lines to check against the firm's own book. Nothing is saved: this is the same rule a quote uses. */
const priceCheckV1 = z.strictObject({
  version: z.literal("price-book-check.v1"),
  lines: z.array(z.strictObject({
    description: z.string().trim().min(1).max(500),
    unit: z.string().trim().min(1).max(40).nullable(),
    trade: z.enum(PRICE_BOOK_TRADES),
    unitPricePence: z.number().int().min(0).max(10_000_000).nullable(),
    // The line's own quantity, null when it has none, so a number in the line is checked exactly as the quote fill checks it.
    quantity: z.string().trim().max(40).nullable(),
  })).min(1).max(50),
});

/** V2-Q93: prices quote lines from the firm's own book. Writes nothing: the builder saves each price through the usual quote save. */
const priceRequestV1 = z.strictObject({ version: z.literal("price-book-price.v1"), lines: z.array(priceableLineV1).min(1).max(200) });

export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  const body: unknown = await request.json().catch(() => null);
  const quote = priceRequestV1.safeParse(body), check = priceCheckV1.safeParse(body);
  if (!quote.success && !check.success) return failure("PRICE_BOOK_INVALID", 400);
  if (quote.success) {
    try {
      const lines = await (await workspaceApplication()).priceBook.price(quote.data.lines);
      return NextResponse.json({ version: "price-book-price.v1", lines }, { headers });
    } catch (error) {
      return refusal(error);
    }
  }
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  // The answer names the firm's own rates, so it goes only to the session whose book the screen is showing.
  const switched = await sameSession(request);
  if (switched) return switched;
  try {
    return NextResponse.json({ lines: await (await workspaceApplication()).priceBook.price(check.data!.lines) }, { headers });
  } catch (error) {
    return refusal(error);
  }
}
