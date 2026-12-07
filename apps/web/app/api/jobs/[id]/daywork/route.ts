import { NextResponse } from "next/server";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { practiceFailure } from "../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
// V2-F7: the builder's daywork sheets. Approval is the customer's, through the customer portal's extra approval.
async function reply(request: Request, id: string, write: boolean) {
  if (write && !isTrustedBrowserOrigin(request)) return NextResponse.json({ code: "ORIGIN_FORBIDDEN" }, { status: 403, headers });
  try {
    const app = (await workspaceApplication()).daywork;
    return NextResponse.json(write ? await app.command(id, await request.json()) : await app.list(id), { headers });
  } catch (error) {
    const denied = practiceFailure(error);
    if (denied) { denied.headers.set("Cache-Control", "no-store"); return denied; }
    const code = error instanceof Error && "code" in error ? String(error.code) : "DAYWORK_UNAVAILABLE";
    const status = ["DAYWORK_VERSION_CONFLICT", "DAYWORK_COMMAND_CONFLICT", "DAYWORK_CLOSED", "DAYWORK_JOB_NOT_LIVE"].includes(code) ? 409
      : code === "DAYWORK_EDITOR_REQUIRED" ? 403 : code === "DAYWORK_NOT_FOUND" ? 404
      : code === "DAYWORK_INVALID" || error instanceof SyntaxError ? 400 : 503;
    return NextResponse.json({ code: status === 503 ? "DAYWORK_UNAVAILABLE" : code }, { status, headers });
  }
}
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return reply(request, (await params).id, false);
}
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return reply(request, (await params).id, true);
}
