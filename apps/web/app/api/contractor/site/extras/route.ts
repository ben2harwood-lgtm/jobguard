import "server-only";
import { NextResponse } from "next/server";
import { assertSiteExtraMode, siteVisitHttpFailure } from "@jobguard/api/workspace";
import { workspaceApplication } from "../../../../lib/workspace-server";
const headers = { "cache-control": "no-store" };
const failure = (error: unknown) => { const { status, body } = siteVisitHttpFailure(error); return NextResponse.json(body, { status, headers }); };
/** C4d: the signed-in site worker's own logged extras, for any synthetic company. */
export async function GET() {
 try {
  assertSiteExtraMode();
  return NextResponse.json(await (await workspaceApplication()).siteExtras.myExtras(), { status: 200, headers });
 } catch (error) { return failure(error); }
}
