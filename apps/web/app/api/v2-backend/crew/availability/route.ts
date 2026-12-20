import type { CrewAvailabilityCommand } from "@jobguard/db";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { failure, headers, refusal, signedIn } from "../crew-access";

export const dynamic = "force-dynamic";

// V2-DF-3, V2 only. One crew-availability.v1 command: the whole of one crew record's working days and days off.
// A commandId replays, expectedRevision guards a change, and only the signed-in firm's own crew can be given days.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CREW_AVAILABILITY_INVALID", 400); }
  try {
    const saved = await (await workspaceApplication()).crewContacts.recordAvailability(body as CrewAvailabilityCommand);
    return NextResponse.json(saved, { status: 201, headers });
  } catch (error) {
    return refusal(error, "CREW_AVAILABILITY_UNAVAILABLE");
  }
}
