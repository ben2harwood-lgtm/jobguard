import { v2FeatureMode } from "@jobguard/core";
import { CrewDayListError } from "@jobguard/api/workspace";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import { hasSyntheticSession } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { failure, planFailure } from "../work-plan/plan-response";

type Route = { params: Promise<{ id: string }> };

function listFailure(error: unknown) {
  if (error instanceof CrewDayListError) return failure(error.code, error.code === "CREW_LIST_EDITOR_REQUIRED" ? 403 : 409);
  return planFailure(error);
}

// V2-E8, V2 only. Tomorrow's list per crew record and whether it has gone to the practice catcher. GET writes nothing.
export async function GET(_request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  // Crew lists stay off in the pilot (Ben, 18 Dec): the card says so, and the send below refuses too.
  if (v2FeatureMode(process.env) === "pilot") return failure("CREW_LIST_PILOT_OFF", 409);
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) return failure("UNAUTHENTICATED", 401);
  try {
    const view = await (await workspaceApplication()).crewDayLists.read((await params).id);
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return listFailure(error);
  }
}

// Sends each ready list once, from 6pm London. A re-run sends nothing twice.
export async function POST(request: Request, { params }: Route) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  if (v2FeatureMode(process.env) === "pilot") return failure("CREW_LIST_PILOT_OFF", 409);
  // V2-PAIR-1, rule 21: configured origins only, never the request URL or forwarded headers.
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const body = await request.json().catch(() => null) as { version?: unknown } | null;
  if (body?.version !== "v2-crew-day-lists-send.v1" || Object.keys(body).length !== 1) return failure("CREW_LIST_INVALID_COMMAND", 400);
  try {
    const view = await (await workspaceApplication()).crewDayLists.send((await params).id);
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return listFailure(error);
  }
}
