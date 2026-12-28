import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { pageSessionRefusal } from "../../../../lib/page-session";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { headers, refusal, signedIn } from "../crew-access";

export const dynamic = "force-dynamic";

// DB-C12a, V2 only. Every crew record booked on two of the signed-in firm's jobs on one day in the eight weeks from today (London), for Today.
// uncheckedCount is the jobs that weren't checked (a plan that couldn't be read, or past the read's limit), so the screen never says "no clashes" for them. Writes nothing.
export async function GET(request: Request) {
  const switched = pageSessionRefusal(request, (await cookies()).get("jg_session")?.value);
  if (switched) return switched;
  const refused = await signedIn();
  if (refused) return refused;
  try {
    return NextResponse.json(await (await workspaceApplication()).planClashes.readFirm(), { headers });
  } catch (error) {
    return refusal(error, "CREW_CLASHES_UNAVAILABLE");
  }
}
