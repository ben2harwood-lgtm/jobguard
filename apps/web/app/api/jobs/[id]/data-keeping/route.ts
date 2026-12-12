import { NextResponse } from "next/server";
import { isTrustedBrowserOrigin } from "../../../contractor/origin";
import { builderDataKeeping, keepingFailure, keepingHeaders, keepingMode } from "../../../../lib/v2-data-keeping-server";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ id: string }> };

// V2 practice: how long this job's records and saved spoken words are kept, and the builder's deed answer.
export async function GET(_request: Request, { params }: RouteContext) {
  if (!keepingMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: keepingHeaders });
  try {
    return NextResponse.json(await (await builderDataKeeping()).status((await params).id), { headers: keepingHeaders });
  } catch (error) { return keepingFailure(error); }
}

// Sets the deed answer, or erases the saved spoken words once the keep period is over. Nothing is sent.
export async function POST(request: Request, { params }: RouteContext) {
  if (!keepingMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: keepingHeaders });
  if (!isTrustedBrowserOrigin(request)) return NextResponse.json({ code: "ORIGIN_REFUSED" }, { status: 403, headers: keepingHeaders });
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ code: "KEEPING_INVALID_COMMAND" }, { status: 400, headers: keepingHeaders }); }
  try {
    return NextResponse.json(await (await builderDataKeeping()).command((await params).id, raw as never), { headers: keepingHeaders });
  } catch (error) { return keepingFailure(error); }
}
