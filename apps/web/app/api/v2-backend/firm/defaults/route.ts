import { AuthError } from "@jobguard/api/identity";
import { FirmDefaultError, type FirmDefaultCommand } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { sameSession, sessionBinding } from "../../price-book/shared";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function failure(code: string, status: number) {
  return NextResponse.json({ code }, { status, headers });
}

const statuses: Record<FirmDefaultError["code"], number> = {
  FIRM_DEFAULT_INVALID: 400, FIRM_DEFAULT_VERSION_CONFLICT: 409, FIRM_DEFAULT_COMMAND_CONFLICT: 409,
  FIRM_DEFAULT_EDITOR_REQUIRED: 403,
};

function refusal(error: unknown) {
  if (error instanceof FirmDefaultError) {
    return failure(error.code === "FIRM_DEFAULT_EDITOR_REQUIRED" ? "FORBIDDEN" : error.code, statuses[error.code]);
  }
  if (error instanceof AuthError) {
    return error.code === "UNAUTHENTICATED" ? failure("UNAUTHENTICATED", 401) : failure("FORBIDDEN", 403);
  }
  return practiceFailure(error) ?? failure("FIRM_DEFAULT_UNAVAILABLE", 503);
}

// A linked practice session must also carry its exact browser pairing, before any read or write.
async function signedIn(): Promise<{ refused: NextResponse } | { sessionId: string }> {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return { refused: failure("NOT_FOUND", 404) };
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!sessionId || !hasSyntheticSession(sessionId)) return { refused: failure("UNAUTHENTICATED", 401) };
  try {
    await enforcePracticePair(syntheticPool(), sessionId);
  } catch (error) {
    return { refused: refusal(error) };
  }
  return { sessionId };
}

// Q147 (DF-16), V2 only, builder-only: the firm's current defaults, or none. Like the price book on the same screen,
// the answer names the session it was read for, so a page loaded for one firm never saves into another (Codex #1376 P1).
export async function GET() {
  const signed = await signedIn();
  if ("refused" in signed) return signed.refused;
  try {
    const view = await (await workspaceApplication()).firmDefaults.read({ version: "v2-firm-default-query.v1" });
    return NextResponse.json({ ...view, session: sessionBinding(signed.sessionId) }, { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One v2-firm-default.v1 command: a commandId replays, expectedRevision guards a change. A save must come from the
// session that loaded the screen (the price book's own binding): one signed in as someone else in another tab is refused.
export async function POST(request: Request) {
  const signed = await signedIn();
  if ("refused" in signed) return signed.refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  const switched = await sameSession(request);
  if (switched) return switched;
  let body: unknown;
  try { body = await request.json(); } catch { return failure("FIRM_DEFAULT_INVALID", 400); }
  try {
    return NextResponse.json(await (await workspaceApplication()).firmDefaults.record(body as FirmDefaultCommand), { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
