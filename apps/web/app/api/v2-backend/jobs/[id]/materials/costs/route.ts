import { MaterialCostError, materialSeedV1 } from "@jobguard/api/workspace";
import { NextResponse } from "next/server";
import { practiceFailure } from "../../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../../lib/workspace-server";

// Q130 (DF-5): builder-only. The cost behind the accepted quote's price-book material lines, seeded once per revision.
type Route = { params: Promise<{ id: string }> };
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
function failure(error: unknown) {
  if (error instanceof MaterialCostError) return reply({ code: error.code },
    error.code === "MATERIAL_COST_EDITOR_REQUIRED" ? 403 : error.code.endsWith("CONFLICT") || error.code.endsWith("NO_ACCEPTED_QUOTE") ? 409 : 400);
  return practiceFailure(error) ?? reply({ code: "MATERIAL_COST_UNAVAILABLE" }, 503);
}

export async function GET(_request: Request, { params }: Route) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  try {
    const { id } = await params;
    const { materialCosts } = await workspaceApplication();
    return reply(await materialCosts.read(id, { version: "v2-material-cost-query.v1" }));
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: Route) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  const command = materialSeedV1.safeParse(await request.json().catch(() => null));
  if (!command.success) return reply({ code: "MATERIAL_COST_INVALID" }, 400);
  try {
    const { id } = await params;
    const { materialCosts } = await workspaceApplication();
    return reply(await materialCosts.seed(id, command.data));
  } catch (error) { return failure(error); }
}
