import { AuthError } from "@jobguard/api/identity";
import { FirmDefaultError, type FirmDefaultCommand } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { enforcePracticePair } from "../../../../lib/linked-practice-entry";
import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { workspaceApplication } from "../../../../lib/workspace-server";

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
async function signedIn() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1") return failure("NOT_FOUND", 404);
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return failure("UNAUTHENTICATED", 401);
  try {
    await enforcePracticePair(syntheticPool(), sessionId);
  } catch (error) {
    return refusal(error);
  }
  return null;
}

// Q147 (DF-16), V2 only, builder-only: the firm's current defaults, or none.
export async function GET() {
  const refused = await signedIn();
  if (refused) return refused;
  try {
    return NextResponse.json(await (await workspaceApplication()).firmDefaults.read({ version: "v2-firm-default-query.v1" }), { headers });
  } catch (error) {
    return refusal(error);
  }
}

// One v2-firm-default.v1 command: a commandId replays, expectedRevision guards a change.
export async function POST(request: Request) {
  const refused = await signedIn();
  if (refused) return refused;
  if (!isTrustedBrowserOrigin(request)) return failure("ORIGIN_FORBIDDEN", 403);
  let body: unknown;
  try { body = await request.json(); } catch { return failure("FIRM_DEFAULT_INVALID", 400); }
  try {
    return NextResponse.json(await (await workspaceApplication()).firmDefaults.record(body as FirmDefaultCommand), { status: 201, headers });
  } catch (error) {
    return refusal(error);
  }
}
