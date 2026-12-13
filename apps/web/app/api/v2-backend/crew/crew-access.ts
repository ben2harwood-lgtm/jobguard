import { AuthError } from "@jobguard/api/identity";
import { CrewAvailabilityError, CrewContactError, CrewImportError } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../lib/synthetic-server";

// V2-C3C-UI and DF-3: the sign-in check and refusals shared by the crew, availability and import routes.
export const headers = { "Cache-Control": "no-store" };

export function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<string, number> = {
  CREW_CONTACT_INVALID: 400, CREW_CONTACT_VERSION_CONFLICT: 409, CREW_CONTACT_COMMAND_CONFLICT: 409,
  CREW_AVAILABILITY_INVALID: 400, CREW_AVAILABILITY_VERSION_CONFLICT: 409, CREW_AVAILABILITY_COMMAND_CONFLICT: 409,
  CREW_AVAILABILITY_CREW_NOT_FOUND: 404,
  CREW_IMPORT_INVALID: 400, CREW_IMPORT_TOO_MANY_ROWS: 400, CREW_IMPORT_COMMAND_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409,
};
const editorRequired = new Set(["CREW_CONTACT_EDITOR_REQUIRED", "CREW_AVAILABILITY_EDITOR_REQUIRED", "CREW_IMPORT_EDITOR_REQUIRED"]);

export function refusal(error: unknown, unavailable = "CREW_CONTACT_UNAVAILABLE") {
  if (error instanceof CrewContactError || error instanceof CrewAvailabilityError || error instanceof CrewImportError) {
    return editorRequired.has(error.code) ? failure("FORBIDDEN", 403) : failure(error.code, statuses[error.code] ?? 400);
  }
  if (error instanceof AuthError) {
    return error.code === "UNAUTHENTICATED" ? failure("UNAUTHENTICATED", 401) : failure("FORBIDDEN", 403);
  }
  return practiceFailure(error) ?? failure(unavailable, 503);
}

// A linked practice session must also carry its exact browser pairing, before any read or write.
export async function signedIn() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return failure("UNAUTHENTICATED", 401);
  try {
    await enforcePracticePair(syntheticPool(), sessionId);
  } catch (error) {
    return refusal(error);
  }
  return null;
}
