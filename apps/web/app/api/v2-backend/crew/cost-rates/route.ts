import { AuthError } from "@jobguard/api/identity";
import { CrewCostRateError, type CrewCostRateCommand } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";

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
async function signedIn() {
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

// Q129 (DF-4), V2 only, builder-only: the firm owner's current cost day-rate for each crew record.
export async function GET() {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    const rates = await (await workspaceApplication()).crewCostRates.list({ version: "crew-cost-rate-query.v1" });
    return NextResponse.json({ rates }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One crew-cost-rate.v1 command: a commandId replays, expectedRevision guards a change.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CREW_COST_RATE_INVALID", 400); }
  try {
    const rate = await (await workspaceApplication()).crewCostRates.record(body as CrewCostRateCommand);
    return NextResponse.json(rate, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
