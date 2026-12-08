import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

/** The header a designed page sends to say which session it was loaded under. */
export const PAGE_SESSION_HEADER = "x-jobguard-page-session";

/**
 * Names the session a page was loaded under without revealing it: a one-way, purpose-bound digest of the
 * `jg_session` cookie. /api/session hands it to the page once; reads that must belong to that page send it back.
 */
export function pageSessionBinding(sessionId: string): string {
  return createHash("sha256").update(`jobguard-v2-page-session:${sessionId}`).digest("base64url");
}

/**
 * True only when the request carries the binding of the session its own cookie names. Signing in as another account
 * in a second tab replaces the cookie, so an older page's read is refused instead of showing the new account's rows.
 */
export function samePageSession(request: Request, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  const sent = Buffer.from(request.headers.get(PAGE_SESSION_HEADER) ?? ""), expected = Buffer.from(pageSessionBinding(sessionId));
  return sent.length === expected.length && timingSafeEqual(sent, expected);
}
