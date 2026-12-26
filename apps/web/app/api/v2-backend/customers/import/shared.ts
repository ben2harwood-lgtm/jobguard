import { CustomerImportError } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { samePageSession } from "../../../../lib/page-session";
import { practiceFailure } from "../../../../lib/synthetic-server";
import { failure } from "../../price-book/shared";

export { failure, headers, signedIn } from "../../price-book/shared";

const statuses: Record<CustomerImportError["code"], number> = {
  CUSTOMER_IMPORT_STALE: 409, CUSTOMER_IMPORT_COMMAND_CONFLICT: 409,
  CUSTOMER_IMPORT_INVALID: 400, CUSTOMER_IMPORT_EDITOR_REQUIRED: 403, CUSTOMER_IMPORT_DUPLICATE: 409, CUSTOMER_IMPORT_SAME_CUSTOMER: 409,
};

export function refusal(error: unknown) {
  if (error instanceof CustomerImportError) {
    return failure(error.code === "CUSTOMER_IMPORT_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  return practiceFailure(error) ?? failure("CUSTOMER_IMPORT_UNAVAILABLE", 503);
}

/**
 * The rows go into the firm the page was loaded for: the preview and the add must both send the page's own session
 * binding (see /api/session), so signing in as another firm in a second tab, before or after the preview, is refused.
 */
export async function sameSession(request: Request) {
  if (samePageSession(request, (await cookies()).get("jg_session")?.value)) return null;
  return failure("CUSTOMER_IMPORT_SESSION_CHANGED", 409);
}
