import { NextResponse } from "next/server";
import { builderFactReminders, builderOrigin, factReminderFailure, factReplyHeaders } from "../../../../lib/v2-fact-reply-server";
import { v2FeatureMode } from "@jobguard/core";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ id: string }> };
// CW-46 run area: the builder's side opens in the V2 pilot too. Anything that would send stays off there (refused in
// the application); the customer's reply link keeps factReplyMode (rehearsal only).
const open = () => v2FeatureMode(process.env) !== null;

// V2 practice: reminders for unanswered reply requests. Local catcher only.
export async function GET(_request: Request, { params }: RouteContext) {
  if (!open()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: factReplyHeaders });
  try { return NextResponse.json(await (await builderFactReminders()).read((await params).id), { headers: factReplyHeaders }); }
  catch (error) { return factReminderFailure(error); }
}

export async function POST(request: Request, { params }: RouteContext) {
  if (!open()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: factReplyHeaders });
  if (!builderOrigin(request)) return NextResponse.json({ code: "ORIGIN_REFUSED" }, { status: 403, headers: factReplyHeaders });
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ code: "REMINDER_INVALID_COMMAND" }, { status: 400, headers: factReplyHeaders }); }
  try { return NextResponse.json(await (await builderFactReminders()).run((await params).id, raw as never), { headers: factReplyHeaders }); }
  catch (error) { return factReminderFailure(error); }
}
