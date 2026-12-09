import { NextResponse } from "next/server";
import { builderOrigin, factReplyFailure, factReplyHeaders, factReplyMode } from "../../../../lib/v2-fact-reply-server";
import { builderSpokenQuestions, spokenQuestionBody } from "../../../../lib/v2-spoken-question-server";

export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ id: string }> };

// V2 practice: questions from the reviewed spoken quote, offered as draft open questions.
// Nothing is created until the builder confirms one, and nothing is sent from here.
export async function GET(_request: Request, { params }: RouteContext) {
  if (!factReplyMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: factReplyHeaders });
  try {
    const offers = await (await builderSpokenQuestions()).spokenOffers((await params).id);
    return NextResponse.json({ version: "v2-spoken-questions.v1", offers }, { headers: factReplyHeaders });
  } catch (error) { return factReplyFailure(error); }
}

export async function POST(request: Request, { params }: RouteContext) {
  if (!factReplyMode()) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: factReplyHeaders });
  if (!builderOrigin(request)) return NextResponse.json({ code: "ORIGIN_REFUSED" }, { status: 403, headers: factReplyHeaders });
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ code: "OPEN_FACT_INVALID_COMMAND" }, { status: 400, headers: factReplyHeaders }); }
  const body = spokenQuestionBody(raw);
  if (!body) return NextResponse.json({ code: "OPEN_FACT_INVALID_COMMAND" }, { status: 400, headers: factReplyHeaders });
  try {
    const app = await builderSpokenQuestions();
    const jobId = (await params).id;
    const result = body.kind === "confirm" ? await app.command(jobId, body.command) : await app.dismissSpoken(jobId, body.command);
    return NextResponse.json(result, { headers: factReplyHeaders });
  } catch (error) { return factReplyFailure(error); }
}
