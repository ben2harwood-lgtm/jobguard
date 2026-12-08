import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { priceableLineV1 } from "@jobguard/core";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
}

const priceRequestV1 = z.strictObject({ version: z.literal("price-book-price.v1"), lines: z.array(priceableLineV1).min(1).max(200) });

// V2-Q93, V2 only. Prices quote lines from the signed-in firm's own price book. Writes nothing: the builder
// sees each book price on the quote and saves it through the usual quote save.
export async function POST(request: Request) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  const parsed = priceRequestV1.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return failure("PRICE_BOOK_INVALID", 400);
  try {
    const lines = await (await workspaceApplication()).priceBook.price(parsed.data.lines);
    return NextResponse.json({ version: "price-book-price.v1", lines }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return practiceFailure(error) ?? failure("PRICE_BOOK_UNAVAILABLE", 503);
  }
}
