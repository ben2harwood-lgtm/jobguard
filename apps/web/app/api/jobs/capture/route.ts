import { hasSyntheticSession, practiceFailure, syntheticPool } from "../../../lib/synthetic-server";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { CaptureApplicationError } from "@jobguard/api/workspace";
import { authenticatePracticeSession, CaptureConflictError } from "@jobguard/db";
import { workspaceApplication } from "../../../lib/workspace-server";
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
    return NextResponse.json(await workspace.capture.create(body), { status: 201 });
  } catch (e) {
    const denied = practiceFailure(e);
    if (denied) return denied;
    const code = e instanceof CaptureApplicationError || e instanceof CaptureConflictError ? e.code : "DATABASE_UNAVAILABLE";
    return NextResponse.json({ code, originalInputRetained: true }, {
      status: code === "CAPTURE_ID_REUSED" ? 409 : code === "TENANT_FORBIDDEN" ? 403 : code === "DATABASE_UNAVAILABLE" ? 503 : 400,
    });
  }
}
