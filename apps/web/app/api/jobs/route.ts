import { practiceInvoiceResponseV1 } from "@jobguard/api/customer-invoice-contracts";
import { deriveJobPaymentState, jobPaymentFacts } from "../../lib/invoice-payment-state";
import type { JobSummary } from "../../lib/contracts";
import { practiceFailure } from "../../lib/synthetic-server";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { workspaceApplication } from "../../lib/workspace-server";
import { tenantIdV1 } from "../../lib/contracts";
import { hasSyntheticSession, syntheticWorkspace } from "../../lib/synthetic-server";
import { pageSessionRefusal } from "../../lib/page-session";

export async function GET(request: NextRequest) {
  const cookie = (await cookies()).get("jg_session")?.value;
  if (!hasSyntheticSession(cookie)) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  // A designed page sends the session it was loaded under: after an account switch in another tab its reload (on focus)
  // is refused instead of listing the new session's jobs under the old page. Checked before anything is read.
  const switched = pageSessionRefusal(request, cookie);
  if (switched) return switched;
  const parsed = tenantIdV1.safeParse(request.nextUrl.searchParams.get("tenantId"));
  let workspace: Awaited<ReturnType<typeof syntheticWorkspace>>;
  try { workspace = await syntheticWorkspace(); } catch (practiceError){const denied=practiceFailure(practiceError);if(denied)return denied; return NextResponse.json({ code: "DATABASE_UNAVAILABLE", recoverable: true }, { status: 503 }); }
  if (!parsed.success || !workspace.tenants.some(({ id }) => id === parsed.data)) return NextResponse.json({ code: "TENANT_FORBIDDEN" }, { status: 403 });
  const requestedJob = request.nextUrl.searchParams.get("jobId");
  if(parsed.data===workspace.tenants[0]?.id){
    try {
      const application=await workspaceApplication();
      const projected=await application.parties.list({sessionId:cookie!});
      // CW-22: the firm's practice job is listed, marked, so the screens can leave it out of the firm's figures.
      const practiceIds=new Set(process.env.JOBGUARD_LOCAL_V2==="1"?await application.practiceJobs.list():[]);
      const ownIds=projected.jobs.filter(job=>!workspace.jobs.some(example=>example.id===job.id)).map(job=>job.id);
      const payments=new Map<string,JobSummary["customerPayment"]>();
      if(ownIds.length){
        try {
          const groups=await application.customerInvoice.listForJobs(ownIds);
          for(const id of ownIds){
            const matches=groups.filter(group=>group.jobId===id);
            if(matches.length!==1)continue;
            try {
              const group=practiceInvoiceResponseV1.parse(matches[0]);
              const state=deriveJobPaymentState(jobPaymentFacts(group)).state;
              const labels={not_invoiced:"not_due",unpaid:"due",part_paid:"part_paid",paid:"settled"} as const;
              payments.set(id,state in labels?labels[state as keyof typeof labels]:"unknown");
            } catch { payments.set(id,"unknown"); }
          }
        } catch(error){const denied=practiceFailure(error);if(denied)return denied;}
      }
      workspace.jobs=projected.jobs.map(job=>{
        const existing=workspace.jobs.find(value=>value.id===job.id);
        return {id:job.id,tenantId:parsed.data,title:job.title,status:job.status,customerLabel:job.customerLabel,siteLabel:job.siteLabel,updatedLabel:"",
          document:existing?.document??{kind:"unknown",reference:null,delivery:"unknown"},customerPayment:existing?.customerPayment??payments.get(job.id)??"unknown",pilotNoCharge:existing?.pilotNoCharge??false,practice:practiceIds.has(job.id)};
      });
    }
    catch(error){const denied=practiceFailure(error);if(denied)return denied;return NextResponse.json({code:"DATABASE_UNAVAILABLE",recoverable:true},{status:503});}
  }
  const visible = workspace.jobs.filter((job) => job.tenantId === parsed.data);
  if (requestedJob && !visible.some((job) => job.id === requestedJob)) return NextResponse.json({ code: "NOT_FOUND" }, { status: 404 });
  return NextResponse.json({ version: 1, tenantId: parsed.data, jobs: requestedJob ? visible.filter((job) => job.id === requestedJob) : visible }, { headers: { "Cache-Control": "no-store" } });
}
