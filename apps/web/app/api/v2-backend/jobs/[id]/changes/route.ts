import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { hasSyntheticSession, practiceFailure } from "../../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../../lib/workspace-server";
import { v2FeatureMode } from "@jobguard/core";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // CW-46: rehearsal and the V2 pilot (a read; the practice session check needs a pilot-marked database).
  if (v2FeatureMode(process.env) === null) {
    return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers });
  }
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
  }
  // The job path is the only selector. No caller-selected approvals or invoices.
  if (new URL(request.url).search) return NextResponse.json({ code: "INVALID_QUERY" }, { status: 400, headers });
  try {
    const result = await (await workspaceApplication()).jobChanges.read((await params).id);
    return NextResponse.json(result, { headers });
  } catch (error) {
    return practiceFailure(error) ?? NextResponse.json({ code: "JOB_CHANGES_UNAVAILABLE" }, { status: 503, headers });
  }
}
