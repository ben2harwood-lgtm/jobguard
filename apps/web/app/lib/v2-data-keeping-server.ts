import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { DataKeepingApplication } from "@jobguard/api/workspace";
import { practiceFailure, syntheticPool } from "./synthetic-server";
import { routeErrorCode } from "./route-error-code";

// V2-DF-12: the signed-in builder's keeping and export of one job's data.
export const keepingHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };

export function keepingMode() {
  return process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";
}

export async function builderDataKeeping() {
  return new DataKeepingApplication(syntheticPool(), (await cookies()).get("jg_session")?.value);
}

const CONFLICTS = new Set(["KEEPING_COMMAND_CONFLICT", "KEEPING_JOB_NOT_ENDED", "KEEPING_PERIOD_NOT_OVER",
  "KEEPING_NOTHING_TO_ERASE", "KEEPING_SOURCE_SHARED", "KEEPING_DEED_LOCKED"]);

export function keepingFailure(error: unknown) {
  const denied = practiceFailure(error);
  if (denied) return denied;
  const code = routeErrorCode(error, "KEEPING_INVALID_COMMAND");
  if (!code.startsWith("KEEPING_")) return NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers: keepingHeaders });
  const status = CONFLICTS.has(code) ? 409 : code === "KEEPING_EDITOR_REQUIRED" ? 403 : 400;
  return NextResponse.json({ code }, { status, headers: keepingHeaders });
}
