import { PriceBookError } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { hasSyntheticSession, practiceFailure } from "../../../lib/synthetic-server";

export const headers = { "Cache-Control": "no-store" };

export function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<PriceBookError["code"], number> = {
  PRICE_BOOK_INVALID: 400, PRICE_BOOK_VERSION_CONFLICT: 409, PRICE_BOOK_COMMAND_CONFLICT: 409, PRICE_BOOK_EDITOR_REQUIRED: 403,
};

export function refusal(error: unknown) {
  if (error instanceof PriceBookError) {
    return failure(error.code === "PRICE_BOOK_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  return practiceFailure(error) ?? failure("PRICE_BOOK_UNAVAILABLE", 503);
}

/** V2 only, and signed in (V2-SX): a signed-out caller is refused before the workspace is built. */
export async function signedIn() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  return null;
}
