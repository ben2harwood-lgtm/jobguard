import { PRICE_BOOK_TRADES } from "@jobguard/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, sameSession, signedIn } from "../shared";

export const dynamic = "force-dynamic";

/** Up to 50 quote lines to price from the firm's own book. Nothing is saved: this is the same rule a quote uses. */
const priceCheckV1 = z.strictObject({
  version: z.literal("price-book-check.v1"),
  lines: z.array(z.strictObject({
    description: z.string().trim().min(1).max(500),
    unit: z.string().trim().min(1).max(40).nullable(),
    trade: z.enum(PRICE_BOOK_TRADES),
    unitPricePence: z.number().int().min(0).max(10_000_000).nullable(),
  })).min(1).max(50),
});

export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  // The answer names the firm's own rates, so it goes only to the session whose book the screen is showing.
  const switched = await sameSession(request);
  if (switched) return switched;
  const input = priceCheckV1.safeParse(await request.json().catch(() => null));
  if (!input.success) return failure("PRICE_BOOK_INVALID", 400);
  try {
    return NextResponse.json({ lines: await (await workspaceApplication()).priceBook.price(input.data.lines) }, { headers });
  } catch (error) {
    return refusal(error);
  }
}
