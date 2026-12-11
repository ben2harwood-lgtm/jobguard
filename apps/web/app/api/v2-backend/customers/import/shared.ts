import { createHash, timingSafeEqual } from "node:crypto";
import { CustomerImportError } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { practiceFailure } from "../../../../lib/synthetic-server";
import { failure } from "../../price-book/shared";

export { failure, headers, signedIn } from "../../price-book/shared";

const statuses: Record<CustomerImportError["code"], number> = {
  CUSTOMER_IMPORT_INVALID: 400, CUSTOMER_IMPORT_EDITOR_REQUIRED: 403, CUSTOMER_IMPORT_DUPLICATE: 409, CUSTOMER_IMPORT_SAME_CUSTOMER: 409,
};

export function refusal(error: unknown) {
  if (error instanceof CustomerImportError) {
    return failure(error.code === "CUSTOMER_IMPORT_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  return practiceFailure(error) ?? failure("CUSTOMER_IMPORT_UNAVAILABLE", 503);
}

/** Names the session that read the preview without revealing it: a one-way, purpose-bound digest of the cookie. */
export function sessionBinding(sessionId: string): string {
  return createHash("sha256").update(`jobguard-v2-customer-import-binding:${sessionId}`).digest("base64url");
}
export const BINDING_HEADER = "x-customer-import-session";

/** The rows go into the firm whose session read the preview: signing in as someone else in another tab is refused. */
export async function sameSession(request: Request) {
  const sessionId = (await cookies()).get("jg_session")?.value ?? "";
  const sent = Buffer.from(request.headers.get(BINDING_HEADER) ?? ""), expected = Buffer.from(sessionBinding(sessionId));
  if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) return failure("CUSTOMER_IMPORT_SESSION_CHANGED", 409);
  return null;
}
