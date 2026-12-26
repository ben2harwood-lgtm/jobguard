import { NextResponse } from "next/server";
import { POST as activate } from "../../../../../jobs/[id]/quotes/activation/route";
import { v2FeatureMode } from "@jobguard/core";

// Use the existing web activation handler so it recognizes the linked practice session.
// It checks the configured origin and builds the workspace, which checks a linked session's exact browser
// pairing (V2-PAIR-1).
export function POST(request: Request, context: Parameters<typeof activate>[1]) {
  // CW-46: rehearsal and the V2 pilot. Switching live records no charge in either.
  if (v2FeatureMode(process.env) === null) {
    return NextResponse.json({ code: "NOT_FOUND" }, { status: 404 });
  }
  return activate(request, context);
}
