import { AuthError } from "@jobguard/api/identity";
import { CrewCostRateError, type CrewCostRateCommand } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { sameSession, sessionBinding } from "../../price-book/shared";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<CrewCostRateError["code"], number> = {
  CREW_COST_RATE_INVALID: 400, CREW_COST_RATE_VERSION_CONFLICT: 409, CREW_COST_RATE_COMMAND_CONFLICT: 409,
  CREW_COST_RATE_EDITOR_REQUIRED: 403, CREW_CONTACT_UNAVAILABLE: 404,
};

function refusal(error: unknown) {
  if (error instanceof CrewCostRateError) {
    return failure(error.code === "CREW_COST_RATE_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  if (error instanceof AuthError) {
    return error.code === "UNAUTHENTICATED" ? failure("UNAUTHENTICATED", 401) : failure("FORBIDDEN", 403);
  }
  return practiceFailure(error) ?? failure("CREW_COST_RATE_UNAVAILABLE", 503);
}

// A linked practice session must also carry its exact browser pairing, before any read or write.
async function signedIn(): Promise<{ refused: NextResponse } | { sessionId: string }> {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return { refused: failure("NOT_FOUND", 404) };
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!sessionId || !hasSyntheticSession(sessionId)) return { refused: failure("UNAUTHENTICATED", 401) };
  try {
    await enforcePracticePair(syntheticPool(), sessionId);
  } catch (error) {
    return { refused: refusal(error) };
  }
  return { sessionId };
}

// Q129 (DF-4), V2 only, builder-only: the firm owner's current cost day-rate for each crew record. The answer names the
// session it was read for (the price book's one-way binding), so the panel can hide another account's rates (Codex P1).
export async function GET() {
  const signed = await signedIn();
  if ("refused" in signed) return signed.refused;
  try {
    const rates = await (await workspaceApplication()).crewCostRates.list({ version: "crew-cost-rate-query.v1" });
    return NextResponse.json({ rates, session: sessionBinding(signed.sessionId) }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One crew-cost-rate.v1 command: a commandId replays, expectedRevision guards a change.
// A save must come from the session that loaded the panel: one signed in as someone else in another tab is refused.
export async function POST(request: Request) {
  const signed = await signedIn();
  if ("refused" in signed) return signed.refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CREW_COST_RATE_INVALID", 400); }
  try {
    const rate = await (await workspaceApplication()).crewCostRates.record(body as CrewCostRateCommand);
    return NextResponse.json(rate, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
