import "server-only";
import { NextResponse } from "next/server";
import { SiteExtraError } from "@jobguard/core";
import { assertSiteExtraMode, siteExtraHttpFailure } from "@jobguard/api/workspace";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { isTrustedBrowserOrigin } from "../../../origin";
const headers = { "cache-control": "no-store" };
const failure = (error: unknown) => { const { status, body } = siteExtraHttpFailure(error); return NextResponse.json(body, { status, headers }); };
/** C4c (plan #1290): the practice photo `/site/extra` attaches for a company that is not the Northside demo. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
 if (!isTrustedBrowserOrigin(request)) return failure(new SiteExtraError("ORIGIN_FORBIDDEN"));
 try {
  assertSiteExtraMode();
  let raw: unknown; try { raw = await request.json(); } catch { throw new SiteExtraError("INVALID_COMMAND"); }
  const { id } = await context.params;
  return NextResponse.json(await (await workspaceApplication()).siteExtras.attachPracticePhoto(id, raw), { status: 201, headers });
 } catch (error) { return failure(error); }
}
