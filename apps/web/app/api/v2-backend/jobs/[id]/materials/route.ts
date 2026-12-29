import { v2FeatureMode } from "@jobguard/core";
import { MaterialsError, QuoteApplicationError, StockError, materialLineCommandV1, materialEnquiryCommandV1 } from "@jobguard/api/workspace";
import { NextResponse } from "next/server";
import { practiceFailure } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";

type Route = { params: Promise<{ id: string }> };
// Rehearsal, or (CW-46 plan area) the V2 pilot. Enquiries stay internal drafts; merchant orders stay off.
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1" && v2FeatureMode(process.env) !== null;
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
function failure(error: unknown) {
  if (error instanceof MaterialsError) return reply({ code: error.code },
    error.code.endsWith("CONFLICT") ? 409 : error.code === "MATERIALS_EDITOR_REQUIRED" ? 403 : 400);
  if (error instanceof StockError) return reply({ code: "MATERIALS_UNAVAILABLE" }, 503);
  return practiceFailure(error) ?? reply({ code: "MATERIALS_UNAVAILABLE" }, 503);
}

export async function GET(_request: Request, { params }: Route) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  try {
    const { id } = await params;
    const { materialsEnquiry, quote, stock } = await workspaceApplication();
    const view = await materialsEnquiry.read(id, { version: "v2-materials-query.v1" });
    // V2-E3 is the one stock position: confirmed set-aside packs plus received deliveries.
    const position = await stock.read(id, { version: "v2-stock-query.v1" });
    const { scope } = await quote.get(id).catch((error: unknown) => {
      if (error instanceof QuoteApplicationError && error.code === "NOT_FOUND") return { scope: [] };
      throw error;
    });
    return reply({ ...view, scope: scope.map(item => ({ scopeItemId: item.scopeItemId, description: item.description })),
      stock: position.lines.map(line => ({ scopeItemId: line.scopeItemId, lineKey: line.lineKey,
        setAsidePacks: line.setAsidePacks, receivedPacks: line.receivedPacks, availablePacks: line.availablePacks,
        requiredPacks: line.requiredPacks, shortPacks: line.shortPacks })) });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: Route) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  const raw: unknown = await request.json().catch(() => null);
  const line = materialLineCommandV1.safeParse(raw);
  const enquiry = materialEnquiryCommandV1.safeParse(raw);
  if (!line.success && !enquiry.success) return reply({ code: "MATERIALS_INVALID_COMMAND" }, 400);
  try {
    const { materialsEnquiry } = await workspaceApplication();
    const { id } = await params;
    return reply(line.success ? await materialsEnquiry.saveLine(id, line.data)
      : await materialsEnquiry.generate(id, enquiry.data!));
  } catch (error) { return failure(error); }
}
