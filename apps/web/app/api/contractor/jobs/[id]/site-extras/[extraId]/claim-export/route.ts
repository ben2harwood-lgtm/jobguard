import "server-only";
import { NextResponse } from "next/server";
import { commercialFailure, commercialJson, commercialReader, contractOption } from "../../../../../extra-work-list/transport";
import { isTrustedBrowserOrigin } from "../../../../../origin";
type Route = { params: Promise<{ id: string; extraId: string }> };
/** POST (no body): the caller's claim record as one JSON file to keep (contract extra-claim-export-v1, CC-X1). Same contractor session and refusals as
 * the claim-record read; the job and extra come from the path. Each export is recorded once in the audit chain, so it is a same-origin POST:
 * a link on another site cannot record an export under someone's name. */
export async function POST(request: Request, route: Route) {
 if (!isTrustedBrowserOrigin(request)) return commercialJson({ version: "extra-commercial-read-error.v1", code: "ORIGIN_FORBIDDEN" }, 403);
 try {
  const option = contractOption(request);
  const { id, extraId } = await route.params;
  const { repository, context, session } = await commercialReader();
  const exported = await repository.claimExport(context, session, id, extraId, option);
  return new NextResponse(JSON.stringify(exported, null, 2), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
   "content-disposition": `attachment; filename="claim-${exported.record.extraId}.json"`, "x-content-type-options": "nosniff" } });
 } catch (error) { return commercialFailure(error); }
}
