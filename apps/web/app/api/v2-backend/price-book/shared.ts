import { createHash, timingSafeEqual } from "node:crypto";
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
  PRICE_BOOK_IMPORT_DUPLICATE: 409,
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

/** Names the session that loaded the screen without revealing it: a one-way, purpose-bound digest of the cookie. */
export function sessionBinding(sessionId: string): string {
  return createHash("sha256").update(`jobguard-v2-price-book-binding:${sessionId}`).digest("base64url");
}

export const BINDING_HEADER = "x-price-book-session";

/**
 * A save must come from the session that loaded the prices. Signing in as someone else in another tab replaces the
 * cookie, so a form opened for one firm can never write into another firm's book.
 */
export async function sameSession(request: Request) {
  const sessionId = (await cookies()).get("jg_session")?.value ?? "";
  const sent = Buffer.from(request.headers.get(BINDING_HEADER) ?? ""), expected = Buffer.from(sessionBinding(sessionId));
  if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) return failure("PRICE_BOOK_SESSION_CHANGED", 409);
  return null;
}
