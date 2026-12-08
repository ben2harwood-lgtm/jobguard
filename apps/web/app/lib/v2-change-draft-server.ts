import "server-only";
import { cookies } from "next/headers";
import { ChangeDraftApplication } from "@jobguard/api/workspace";
import { syntheticPool } from "./synthetic-server";

export const changeDraftHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };
/** V2 rehearsal only: the local practice firm, never a real tenant. */
export function changeDraftMode() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo")
    throw Object.assign(new Error("SYNTHETIC_MODE_REQUIRED"), { code: "SYNTHETIC_MODE_REQUIRED" });
}
export function changeDraftOrigin(request: Request) {
  // The launcher configures the external origin. Never derive authority from forwarded headers.
  const origin = process.env.AUTH_ALLOWED_ORIGIN;
  if (!origin || request.headers.get("origin") !== origin) throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
}
export async function changeDraftApplication() {
  changeDraftMode();
  return new ChangeDraftApplication(syntheticPool(), (await cookies()).get("jg_session")?.value);
}

const statuses: Record<string, number> = {
  CHANGE_DRAFT_INVALID_COMMAND: 400, CHANGE_DRAFT_INVALID_QUANTITY: 422, CHANGE_DRAFT_NO_CHANGE: 422,
  CHANGE_DRAFT_LINE_UNPRICED: 422, CHANGE_DRAFT_FORBIDDEN: 403, CHANGE_DRAFT_LINE_NOT_FOUND: 404,
  CHANGE_DRAFT_TASK_NOT_FOUND: 404, CHANGE_DRAFT_NOT_FOUND: 404, CHANGE_DRAFT_COMMAND_CONFLICT: 409,
  CHANGE_DRAFT_VERSION_CONFLICT: 409, CHANGE_DRAFT_NOT_APPROVED: 409,
};
/** A practice-access refusal, wrong mode or wrong origin is one 404; a draft refusal names its code; anything else is 503. */
export function changeDraftFailure(error: unknown) {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && statuses[code]) return Response.json({ code }, { status: statuses[code], headers: changeDraftHeaders });
  if (error instanceof Error && ["NOT_FOUND", "UNAUTHENTICATED", "SYNTHETIC_MODE_REQUIRED", "FORBIDDEN"]
    .some(name => error.message === name || code === name)) {
    return Response.json({ code: "NOT_FOUND" }, { status: 404, headers: changeDraftHeaders });
  }
  return Response.json({ code: "CHANGE_DRAFT_UNAVAILABLE" }, { status: 503, headers: changeDraftHeaders });
}
