import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ExtraPricingApplication, assertExtraPricingMode, extraPricingHttpFailure } from "@jobguard/api/workspace";
import { syntheticPool } from "../../../../../../../lib/synthetic-server";
// The requests' evidence lists (docs/contracts/extra-entitlement-v1.md, EP-CC-S2b): GET, read-only, contractor session only.
// Each request's list as stored when it opened, with a rejection's reason and note. The path names the job and extra.
const headers = { "cache-control": "no-store" };
export async function GET(_request: Request, context: { params: Promise<{ id: string; extraId: string }> }) {
 try {
  assertExtraPricingMode();
  const { id, extraId } = await context.params;
  const principal = { version: "contractor-principal.v1", sessionId: (await cookies()).get("jg_session")?.value };
  return NextResponse.json(await new ExtraPricingApplication(syntheticPool()).evidence(principal, id, extraId), { headers });
 } catch (error) { const { status, body } = extraPricingHttpFailure(error); return NextResponse.json(body, { status, headers }); }
}
