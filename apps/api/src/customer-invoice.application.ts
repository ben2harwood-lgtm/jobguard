import { PracticeAccess } from "./practice-access.js";
import type{Pool}from"pg";import{DEMO_MEMBERSHIP_ID,DEMO_TENANT_ID,GuardedPracticeInvoiceRepository,PilotInvoiceRepository,PracticeInvoiceRepository,practiceMaterialPool,withTenant}from"@jobguard/db";import{v2FeatureMode}from"@jobguard/core";import{pilotInvoiceList}from"./pilot-invoice-list.js";import{practiceCreditIssueV1,practiceCreditPreviewV1,practiceInvoiceIssueV1,practiceReceiptRecordV1,practiceReceiptReverseV1}from"./customer-invoice.contracts.js";

export class CustomerInvoiceApplication{ private readonly access: PracticeAccess; private repo;private pilot;constructor(private pool:Pool, sessionId?: string){this.access = new PracticeAccess(pool, sessionId);this.repo=new GuardedPracticeInvoiceRepository(pool,sessionId);this.pilot=new PilotInvoiceRepository(pool,sessionId)}async get(jobId:string){const practice = await this.access.job(jobId);const listed=await this.repo.listWithStages(practice.context,jobId);
// PILOT-INVOICE: in the pilot each invoice is to the customer on its frozen copy (pilotInvoiceList). Rehearsal is unchanged.
if(v2FeatureMode(process.env)==="pilot")return pilotInvoiceList(jobId,listed,new Map((await this.pilot.listForJob(practice.context,jobId)).map(row=>[row.invoiceId,row.document])));
return{version:1 as const,environment:"synthetic_demo" as const,jobId,...listed}}async listForJobs(jobIds:readonly string[]){
 const practice=await this.access.session();
 const groups=await this.repo.listForJobs(practice.context,jobIds,practice.digest);
 // Codex BA18: in the pilot the bulk list says what get() says: each invoice to the customer on its frozen copy, not sent.
 if(v2FeatureMode(process.env)==="pilot")return Promise.all(groups.map(async group=>pilotInvoiceList(group.jobId,group,new Map((await this.pilot.listForJob(practice.context,group.jobId)).map(row=>[row.invoiceId,row.document])))));
 return groups.map(group=>({version:1 as const,environment:"synthetic_demo" as const,...group}));
}async issue(jobId:string,raw:unknown){const practice = await this.access.job(jobId);
 // Only V2 close-out can issue a final invoice through the VAT gate.
 if(v2FeatureMode(process.env)==="pilot")throw new Error("PILOT_INVOICE_NOT_YET");
const c=practiceInvoiceIssueV1.parse(raw),final=await withTenant(this.pool,practice.context,async db=>(await db.$client.query<any>(`SELECT r.source_hash FROM app.final_account_revision r JOIN app.final_account_draft d ON(d.tenant_id,d.current_revision_id)=(r.tenant_id,r.id) WHERE r.tenant_id=$1 AND r.job_id=$2`,[DEMO_TENANT_ID,jobId])).rows[0]);if(!final||final.source_hash.trim()!==c.expectedSourceHash)throw new Error("STALE_FINAL_ACCOUNT_AUTHORIZATION");await this.repo.issue(practice.context,{...c,jobId,actorMembershipId:DEMO_MEMBERSHIP_ID});return this.get(jobId)}async pdf(jobId:string,invoiceId:string){const practice = await this.access.job(jobId);// PILOT-INVOICE: in pilot the customer gets the plain frozen invoice, never the practice artifact.
if(v2FeatureMode(process.env)==="pilot")return this.pilot.pdf(practice.context,jobId,invoiceId);const b=await this.repo.artifact(practice.context,jobId,invoiceId);if(!b)throw new Error("INVOICE_NOT_FOUND");return b}// CREDIT-NOTE A: credits run on the session's authenticated digest (the firm owner's for a linked sign-in), the one
// the job carries, so main's 0659 credit guard admits them. Hashing the session token named no job's digest.
private credits(digest:string){return new PracticeInvoiceRepository(practiceMaterialPool(this.pool,digest))}
async creditView(jobId:string,invoiceId:string){const practice = await this.access.job(jobId);return{version:1 as const,environment:"synthetic_demo" as const,jobId,...await this.credits(practice.digest).creditView(practice.context,jobId,invoiceId)}}async previewCredit(jobId:string,raw:unknown){const practice = await this.access.job(jobId);const c=practiceCreditPreviewV1.parse(raw);return this.credits(practice.digest).previewCredit(practice.context,{jobId,...c})}async issueCredit(jobId:string,raw:unknown){const practice = await this.access.job(jobId);
 const parsed = practiceCreditIssueV1.safeParse(raw);
 if (!parsed.success) {
   if (v2FeatureMode(process.env) === "pilot") throw new Error("PILOT_INVOICE_NOT_YET");
   throw parsed.error;
 }
 const c = parsed.data;
 await this.credits(practice.digest).issueCredit(practice.context,{jobId,...c,actorMembershipId:DEMO_MEMBERSHIP_ID});return this.creditView(jobId,c.invoiceId)}async receiptView(jobId:string,invoiceId:string){const practice = await this.access.job(jobId);return{version:1 as const,environment:"synthetic_demo" as const,jobId,...await this.repo.receiptView(practice.context,jobId,invoiceId)}}async recordReceipt(jobId:string,raw:unknown){const practice = await this.access.job(jobId);const c=practiceReceiptRecordV1.parse(raw);await this.repo.recordReceipt(practice.context,{jobId,...c,actorMembershipId:DEMO_MEMBERSHIP_ID});return this.receiptView(jobId,c.invoiceId)}async reverseReceipt(jobId:string,raw:unknown){const practice = await this.access.job(jobId);const c=practiceReceiptReverseV1.parse(raw);await this.repo.reverseReceipt(practice.context,{jobId,...c,actorMembershipId:DEMO_MEMBERSHIP_ID});return this.receiptView(jobId,c.invoiceId)}}
