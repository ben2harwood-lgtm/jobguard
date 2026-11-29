import { trialReply } from "../../../../../lib/trial-server";
import { routeErrorCode } from "../../../../../lib/route-error-code";
import { practiceFailure } from "../../../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
import{cookies}from"next/headers";import{NextResponse}from"next/server";import{hasSyntheticSession}from"../../../../../lib/synthetic-server";import{workspaceApplication}from"../../../../../lib/workspace-server";
const auth=async()=>hasSyntheticSession((await cookies()).get("jg_session")?.value);
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}){
  if (globalThis.process?.env.JOBGUARD_ENV === "pilot_no_charge") {
    const { pilotWorkspaceRoute } = await import("../../../../../lib/pilot-workspace-route.mjs");
    return pilotWorkspaceRoute(request, async app => app.continuation.acceptance((await params).id));
  }
if(!await auth())return NextResponse.json({code:"UNAUTHENTICATED"},{status:401});try{return NextResponse.json(await (await workspaceApplication()).quote.activationView((await params).id));}catch(e){const denied=practiceFailure(e);if(denied)return denied;return NextResponse.json({code:routeErrorCode(e,"DATABASE_UNAVAILABLE")},{status:400});}}
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}){
  if (globalThis.process?.env.JOBGUARD_ENV === "pilot_no_charge") {
    const { pilotWorkspaceRoute } = await import("../../../../../lib/pilot-workspace-route.mjs");
    return pilotWorkspaceRoute(request, async app => app.continuation.activate((await params).id, await request.json().catch(() => null)));
  }
const body=await request.clone().json().catch(()=>null);
// A signed-in owner may also hold a practice session, so the command's own version picks its path.
if((await cookies()).get("jobguard_session")?.value&&(body?.version==="trial-switch-live.v1"||!await auth()))return trialReply(request,(await params).id,"activate");if(!await auth())return NextResponse.json({code:"UNAUTHENTICATED"},{status:401});
// V2-PAIR-1, rule 21: on the local V2 stack a practice switch-live needs a configured origin on every URL that reaches it,
// never the request URL or forwarded headers. Main keeps its existing behaviour.
if(process.env.JOBGUARD_LOCAL_V2==="1"&&!isTrustedBrowserOrigin(request))return NextResponse.json({code:"ORIGIN_FORBIDDEN"},{status:403,headers:{"Cache-Control":"no-store"}});
try{return NextResponse.json(await (await workspaceApplication()).quote.activate((await params).id,body));}catch(e){const denied=practiceFailure(e);if(denied)return denied;const code=routeErrorCode(e,"DATABASE_UNAVAILABLE");return NextResponse.json({code},{status:code.includes("CONFLICT")||code.includes("REQUIRED")?409:400});}}
