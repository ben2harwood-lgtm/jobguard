import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../lib/synthetic-server";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { CaptureApplicationError, PracticeJobError } from "@jobguard/api/workspace";
import { authenticatePracticeSession, CaptureConflictError } from "@jobguard/db";
import { workspaceApplication } from "../../../lib/workspace-server";
import { samePageSession } from "../../../lib/page-session";
import { v2FeatureMode } from "@jobguard/core";
// H1 PL-03: the words are capped at 50,000 characters by the capture contract, but the body was read whole before the
// session check. Check the session first and read at most 1 MiB (50,000 escaped characters fit with room to spare).
const MAX_CAPTURE_BYTES=1_048_576;
const TOO_LARGE=Symbol("too large");
const tooLarge=()=>NextResponse.json({code:"INVALID_CAPTURE",originalInputRetained:true},{status:413});
async function boundedJson(request:Request):Promise<unknown|typeof TOO_LARGE>{
 const declared=Number(request.headers.get("content-length"));
 if(Number.isFinite(declared)&&declared>MAX_CAPTURE_BYTES)return TOO_LARGE;
 const reader=request.body?.getReader();if(!reader)return null;
 const chunks:Uint8Array[]=[];let size=0;
 for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_CAPTURE_BYTES){await reader.cancel().catch(()=>undefined);return TOO_LARGE;}chunks.push(value);}
 const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.byteLength;}
 try{return JSON.parse(new TextDecoder().decode(bytes))}catch{return null}
}
export async function POST(request: Request) {
  const sessionId = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(sessionId)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  try {
    const workspace = await workspaceApplication();
    // Cookie shape and browser pairing alone do not establish that the session is still active.
    await authenticatePracticeSession(syntheticPool(), sessionId);
    const body = await boundedJson(request).catch(() => null);
    if (body === TOO_LARGE) return tooLarge();
    // The guided practice job is off in the V2 pilot for now: its job screens still show the send buttons there.
    if (body !== null && typeof body === "object" && (body as { practiceJob?: unknown }).practiceJob === true && v2FeatureMode(process.env) === "pilot") {
      return NextResponse.json({ code: "PRACTICE_JOB_REFUSED", originalInputRetained: true }, { status: 409 });
    }
    // CW-22 re-check: a guided practice draft must come from a page loaded under this same sign-in, so an older tab
    // can't save into the firm another tab has since signed in to.
    if (body !== null && typeof body === "object" && (body as { practiceJob?: unknown }).practiceJob === true && !samePageSession(request, sessionId)) {
      return NextResponse.json({ code: "SESSION_CHANGED", originalInputRetained: true }, { status: 409 });
    }
    return NextResponse.json(await workspace.capture.create(body), { status: 201 });
  } catch (e) {
    const denied = practiceFailure(e);
    if (denied) return denied;
    // CW-22: a practice draft that could not be marked was not made; nothing is kept.
    if (e instanceof PracticeJobError) {
      return NextResponse.json({ code: e.code, originalInputRetained: true }, { status: e.code === "PRACTICE_JOB_EDITOR_REQUIRED" ? 403 : 409 });
    }
    const code = e instanceof CaptureApplicationError || e instanceof CaptureConflictError ? e.code : "DATABASE_UNAVAILABLE";
    return NextResponse.json({ code, originalInputRetained: true }, {
      status: code === "CAPTURE_ID_REUSED" ? 409 : code === "TENANT_FORBIDDEN" ? 403 : code === "DATABASE_UNAVAILABLE" ? 503 : 400,
    });
  }
}
