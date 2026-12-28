import { v2FeatureMode } from "@jobguard/core";
import { CrewBriefError, WorkPlanError, crewBriefCommandV1, crewBriefQueryV1, type CrewBriefCommand } from "@jobguard/db";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { practiceFailure } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";

type Route = { params: Promise<{ id: string }> };
const enabled = () => process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
function failure(error: unknown) {
  if (error instanceof CrewBriefError || error instanceof WorkPlanError) return reply({ code: error.code },
    error.code.endsWith("CONFLICT") || error.code === "CREW_BRIEF_OUT_OF_DATE" ? 409 : error.code.endsWith("EDITOR_REQUIRED") ? 403 : 400);
  return practiceFailure(error) ?? reply({ code: "CREW_BRIEFS_UNAVAILABLE" }, 503);
}

export async function GET(request: Request, { params }: Route) {
  // CW-46 plan area: crew briefs open in the pilot with the crew pages (after the crew-list session fix), not before.
  if (process.env.JOBGUARD_LOCAL_V2 === "1" && v2FeatureMode(process.env) === "pilot") return reply({ trades: [], briefs: [], code: "PILOT_OFF" });
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  const search = new URL(request.url).searchParams;
  const query = crewBriefQueryV1.safeParse({ version: "v2-crew-brief-query.v1",
    ...(search.has("trade") ? { trade: search.get("trade") } : {}) });
  if (!query.success || (search.has("export") && (search.get("export") !== "internal" || !query.data.trade))) {
    return reply({ code: "CREW_BRIEF_INVALID_QUERY" }, 400);
  }
  try {
    const { id } = await params;
    const { crewBriefs, workPlan } = await workspaceApplication();
    if (search.has("export")) return new Response(await crewBriefs.exportInternal(id, query.data.trade!), {
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json",
        "Content-Disposition": 'attachment; filename="crew-brief-internal.json"' },
    });
    // V2-C9: discovering trades must never make the plan, so read the stored plan only (null until it is made).
    let noQuote = false;
    const plan = await workPlan.view(id, { version: "work-plan-query.v1" }).catch((error: unknown) => {
      if (error instanceof WorkPlanError && error.code === "QUOTE_REVISION_NOT_FOUND") { noQuote = true; return null; }
      throw error;
    });
    // A plan made from a draft quote can't be briefed until the quote is accepted (D4 refuses with
    // CREW_BRIEF_ACCEPTED_PLAN_REQUIRED), so it offers no Make brief (Codex P2 4697291975).
    const draft = plan?.state === "draft";
    // H1 B-02: D4 also refuses a closed job and a cancelled acceptance, so neither offers Make brief; kept briefs still show.
    const life = plan && !draft ? await crewBriefs.lifecycle(id) : null;
    const closed = life?.closed === true, unaccepted = draft || life?.accepted === false;
    // D4 builds approved-extra tasks too (Codex P2 4735131702), so every trade on the stored plan gets a card.
    const trades = unaccepted || closed ? [] : [...new Set(plan?.tasks.map(task => task.trade) ?? [])]
      .filter(trade => !query.data.trade || trade === query.data.trade);
    const code = !plan ? (noQuote ? "QUOTE_REVISION_NOT_FOUND" : "WORK_PLAN_NOT_MADE") : closed ? "JOB_CLOSED" : unaccepted ? "QUOTE_NOT_ACCEPTED" : null;
    return reply({ trades, briefs: await crewBriefs.read(id, query.data), ...(code ? { code } : {}) });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, { params }: Route) {
  if (!enabled()) return reply({ code: "NOT_FOUND" }, 404);
  if (!isTrustedBrowserOrigin(request)) return reply({ code: "ORIGIN_REFUSED" }, 403);
  const body: unknown = await request.json().catch(() => null);
  const command = crewBriefCommandV1.safeParse(body);
  // An exact retry of a command saved before D4 fixed the access-window form must still reach D4, which finds its
  // receipt or refuses it as INVALID_COMMAND itself (Codex P2 4737777705). Any other fault stops here.
  const windowOnly = !command.success && command.error.issues.every(issue =>
    issue.code === "custom" && issue.path.length === 1 && issue.path[0] === "accessWindow");
  if (!command.success && !windowOnly) return reply({ code: "CREW_BRIEF_INVALID_COMMAND" }, 400);
  try {
    const { id } = await params;
    return reply(await (await workspaceApplication()).crewBriefs.generate(id,
      command.success ? command.data : body as CrewBriefCommand));
  } catch (error) { return failure(error); }
}
