import type { CrewContactCommand } from "@jobguard/db";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { workspaceApplication } from "../../../lib/workspace-server";
import { failure, headers, refusal, signedIn } from "./crew-access";

export const dynamic = "force-dynamic";

// V2-C3C-UI, V2 only. The signed-in firm's crew records (the current revision of each) and (DF-3) the availability
// of each one that has any, for the crew picker's warning. Row security keeps every other firm's records out.
export async function GET() {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    const { crewContacts } = await workspaceApplication();
    const [crew, availability] = await Promise.all([crewContacts.list({ version: "crew-contact-query.v1" }),
      crewContacts.listAvailability({ version: "crew-availability-query.v1" })]);
    return NextResponse.json({ crew, availability }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One crew-contact.v1 command, passed to CrewContactApplication.record unchanged: a commandId
// replays, expectedRevision guards a correction, and the made-up phone and .invalid email rules apply.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  // Rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("CREW_CONTACT_INVALID", 400); }
  try {
    const contact = await (await workspaceApplication()).crewContacts.record(body as CrewContactCommand);
    return NextResponse.json(contact, { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
