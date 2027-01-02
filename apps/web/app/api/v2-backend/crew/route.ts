import type { CrewContactCommand } from "@jobguard/db";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../contractor/origin";
import { workspaceApplication } from "../../../lib/workspace-server";
import { cookies } from "next/headers";
import { enforcePracticePair } from "../../../lib/linked-practice-entry";
import { PAGE_SESSION_HEADER, pageSessionRefusal } from "../../../lib/page-session";
import { syntheticPool } from "../../../lib/synthetic-server";
import { failure, headers, refusal, signedIn } from "./crew-access";

export const dynamic = "force-dynamic";

// CREW-PS (outside review P1, 22 Dec): every crew screen sends its page's session, so a read or save without one is
// refused like a changed session, after the sign-in check. Nothing is read or recorded for whichever firm the cookie
// names now. Before, only a screen that sent a binding was checked, and the job plan's picker sent none.
const unbound = (request: Request) => request.headers.has(PAGE_SESSION_HEADER) ? null
  : NextResponse.json({ code: "SESSION_CHANGED" }, { status: 409, headers });

// V2-C3C-UI, V2 only. The signed-in firm's crew records (the current revision of each) and (DF-3) the availability
// of each one that has any, for the crew picker's warning. Row security keeps every other firm's records out.
export async function GET(request: Request) {
  const switched = pageSessionRefusal(request, (await cookies()).get("jg_session")?.value);
  if (switched) return switched;
  const refused = await signedIn();
  if (refused) return refused;
  const missing = unbound(request);
  if (missing) return missing;
  try {
    const { crewContacts } = await workspaceApplication();
    const [crew, availability] = await Promise.all([crewContacts.list({ version: "crew-contact-query.v1" }),
      crewContacts.listAvailability({ version: "crew-availability-query.v1" })]);
    // canEdit is false for the unlinked practice firm, which has no editor (as on the price book).
    const canEdit = await enforcePracticePair(syntheticPool(), (await cookies()).get("jg_session")?.value);
    return NextResponse.json({ crew, availability, canEdit }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One crew-contact.v1 command, passed to CrewContactApplication.record unchanged: a commandId
// replays, expectedRevision guards a correction, and the made-up phone and .invalid email rules apply.
export async function POST(request: Request) {
  // CREW-PS: like GET, a save from a page loaded under another session is refused before anything is recorded, so a
  // crew screen left open from one firm can't add the typed contact to the firm the cookie now names.
  const switched = pageSessionRefusal(request, (await cookies()).get("jg_session")?.value);
  if (switched) return switched;
  const refused = await signedIn();
  if (refused) return refused;
  const missing = unbound(request);
  if (missing) return missing;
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
