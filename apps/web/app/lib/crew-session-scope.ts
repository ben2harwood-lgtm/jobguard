import "server-only";
import { createHash } from "node:crypto";
import { cookies } from "next/headers";

// A request precondition for crew UI, separate from the session token and database digest.
export const crewSessionScope = (sessionId: string | undefined) =>
  sessionId ? createHash("sha256").update("crew-ui.v1:").update(sessionId).digest("hex") : "";

export async function currentCrewSessionScope() {
  return crewSessionScope((await cookies()).get("jg_session")?.value);
}
