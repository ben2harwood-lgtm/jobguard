import { constants } from "node:os";
import { JobWorkStateError } from "@jobguard/core";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { pageSessionRefusal } from "../../../../lib/page-session";
import { isRouteValidationError } from "../../../../lib/route-error-code";
import { hasSyntheticSession, practiceFailure } from "../../../../lib/synthetic-server";
import { workspaceApplication } from "../../../../lib/workspace-server";

function unavailable() {
  return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers: { "Cache-Control": "no-store" } });
}

async function failure(error: unknown, method: "GET" | "POST") {
  if (error instanceof JobWorkStateError) {
    try {
      const work = (await workspaceApplication()).workState.failure(error);
      if (work) return NextResponse.json(work.body, { status: work.status, headers: { "Cache-Control": "no-store" } });
    } catch {
      return unavailable();
    }
  }
  const denied = practiceFailure(error);
  if (denied) return denied;
  if (isRouteValidationError(error)) return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 400 });
  if (!(error instanceof Error) || error instanceof TypeError) return unavailable();
  const code = error.message;
  // Plain business errors use public codes, but connection errors can look like codes too.
  if (!/^[A-Z][A-Z0-9_]*$/.test(code) || code === "DATABASE_UNAVAILABLE" ||
      Object.hasOwn(constants.errno, code) || code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return unavailable();
  }
  const conflict = method === "POST" && (code === "VARIATION_REVISION_CONFLICT" || code.includes("CURRENT"));
  return NextResponse.json({ code }, { status: conflict ? 409 : 400 });
}

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  if (!hasSyntheticSession((await cookies()).get("jg_session")?.value)) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  }
  try {
    return NextResponse.json(await (await workspaceApplication()).variation.get((await params).id));
  } catch (error) {
    return failure(error, "GET");
  }
}

export async function POST(request: Request, { params }: Context) {
  const session = (await cookies()).get("jg_session")?.value;
  const deniedSession = pageSessionRefusal(request, session);
  if (deniedSession) return deniedSession;
  const body = await request.json();
  if (!hasSyntheticSession(session)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try {
    return NextResponse.json(await (await workspaceApplication()).variation.command((await params).id, body));
  } catch (error) {
    return failure(error, "POST");
  }
}
