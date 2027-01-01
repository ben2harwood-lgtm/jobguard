import { practiceOwnedJobsSql, PracticeAccessError } from "./practice-session.js";
import { mapRequestBindingRefusal } from "./request-binding-error.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { recordV2CloseOutActor } from "./v2-close-out-authority.js";
import { v2FeatureMode } from "@jobguard/core";
import { freezePilotCreditNote } from "./v2-pilot-invoice-repository.js";

const amounts = `to_char(i.issued_on,'YYYY-MM-DD') issued_date,COALESCE((SELECT sum(c.amount_pence) FROM app.customer_credit_note c WHERE(c.tenant_id,c.invoice_id)=(i.tenant_id,i.id)),0) credited_pence,
 COALESCE((SELECT sum(p.amount_pence) FROM app.customer_payment p WHERE(p.tenant_id,p.invoice_id)=(i.tenant_id,i.id) AND NOT EXISTS(SELECT 1 FROM app.customer_payment_reversal r WHERE(r.tenant_id,r.payment_id)=(p.tenant_id,p.id))),0) paid_pence`;
type Querier = { query<R extends Record<string, unknown> = any>(sql: string, values?: unknown[]): Promise<{ rows: R[] }> };
/**
 * Q149B: on the V2 database a final invoice deducts the stage invoices already issued for its job (2322's
 * app.v2_final_invoice_deduction, written with it and printed on its paper by 2323). Those amounts were invoiced and
 * are paid on the stage invoices, so they are not owed on the final invoice: they come off its balance, and a receipt
 * for the amount now due clears it. Main's databases have no such table, so there the column is always 0.
 */
/**
 * A credit's VAT and total, the same way as app.issue_practice_customer_credit_note after 2372: half-up 20% on the
 * cumulative credited net, and the credit that reaches the full net takes exactly the VAT that is left. On a V2 final
 * invoice every figure is what the invoice charged, after its stage deductions (outside review R2, A8.37: working it
 * out on the whole account could be a penny off at the end). An invoice with no deductions keeps its own figures.
 */
export function creditFigures(row:{net_pence:unknown;tax_pence:unknown;total_pence:unknown;credited:unknown;credited_net:unknown;credited_tax:unknown;deducted_net?:unknown;deducted_tax?:unknown},netPence:number) {
 const dNet=Number(row.deducted_net??0),dTax=Number(row.deducted_tax??0);
 const net=Number(row.net_pence)-dNet,vat=Number(row.tax_pence)-dTax,total=Number(row.total_pence)-dNet-dTax;
 const creditedNet=Number(row.credited_net),creditedTax=Number(row.credited_tax),credited=Number(row.credited);
 if(creditedNet+netPence>net)throw new Error("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
 const cumulativeNet=creditedNet+netPence,cumulativeTax=cumulativeNet===net?vat:Math.min(Math.floor((cumulativeNet+2)/5),vat);
 const tax=Math.max(0,Math.min(cumulativeTax-creditedTax,vat-creditedTax)),gross=netPence+tax;
 if(gross>total-credited)throw new Error("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
 return {tax,gross,available:total-credited};
}
/** CREDIT-NOTE A: a final invoice's deducted net and VAT, apart (0 when there are none, or off V2). */
export async function finalInvoiceDeductionColumns(client: Querier, alias = "i"): Promise<string> {
 const present = (await client.query<{ present: boolean }>("SELECT to_regclass('app.v2_final_invoice_deduction') IS NOT NULL AS present")).rows[0]?.present === true;
 return present
  ? `COALESCE((SELECT sum(x.net_pence) FROM app.v2_final_invoice_deduction x WHERE(x.tenant_id,x.final_invoice_id)=(${alias}.tenant_id,${alias}.id)),0) deducted_net,
   COALESCE((SELECT sum(x.tax_pence) FROM app.v2_final_invoice_deduction x WHERE(x.tenant_id,x.final_invoice_id)=(${alias}.tenant_id,${alias}.id)),0) deducted_tax`
  : "0::bigint deducted_net, 0::bigint deducted_tax";
}
export async function finalInvoiceDeductedColumn(client: Querier, alias = "i"): Promise<string> {
 const present = (await client.query<{ present: boolean }>("SELECT to_regclass('app.v2_final_invoice_deduction') IS NOT NULL AS present")).rows[0]?.present === true;
 return present
  ? `COALESCE((SELECT sum(x.net_pence+x.tax_pence) FROM app.v2_final_invoice_deduction x WHERE(x.tenant_id,x.final_invoice_id)=(${alias}.tenant_id,${alias}.id)),0) deducted_pence`
  : "0::bigint deducted_pence";
}
/**
 * Pilot invoice recipient (Builder C's invite-to-paid walk, 23 Dec): main's issue routines store the placeholder
 * practice-customer@example.invalid as the invoice recipient, because its delivery and chasing paths must never hold a
 * real address. In the pilot, the address on the frozen paper (2366) is the customer's real one, so views show that.
 * Main's databases have no frozen paper, so there it stays the placeholder. Codex BA18: only in the pilot. Outside it
 * (rehearsal on a V2 database that holds frozen paper) the views keep the placeholder too, so a real address is never
 * read into a practice path.
 */
export async function pilotRecipientColumn(client: Querier, alias = "i"): Promise<string> {
 if (v2FeatureMode(process.env) !== "pilot") return "NULL::text pilot_recipient";
 const present = (await client.query<{ present: boolean }>("SELECT to_regclass('app.v2_pilot_invoice_document') IS NOT NULL AS present")).rows[0]?.present;
 return present
  ? `(SELECT nullif(btrim(d.document->'billTo'->>'email'),'') FROM app.v2_pilot_invoice_document d WHERE (d.tenant_id,d.job_id,d.invoice_id)=(${alias}.tenant_id,${alias}.job_id,${alias}.id)) pilot_recipient`
  : "NULL::text pilot_recipient";
}
export const PLACEHOLDER_RECIPIENT = "practice-customer@example.invalid";
/**
 * Outside review B2.1 (26 Dec): every invoice reply (list, issue, the guarded issue and its replays) selects the same
 * amounts, deductions and recipient and maps them with mapPracticeInvoice, so a reply never shows a different balance.
 */
export async function practiceInvoiceColumns(client: Querier): Promise<string> {
 return `i.*,${amounts},${await finalInvoiceDeductedColumn(client)},${await pilotRecipientColumn(client)}`;
}
/**
 * Codex P1 at 27dc9f9e (Q149B): a job's money is its final invoice's reduced balance PLUS its stage invoices.
 * Stage invoices live in their own V2 tables (2322), so every job-level total and payment label adds them here:
 * each stage invoice with its unreversed receipts. Main's databases have no such table, so there it is empty.
 */
/** CREDIT-NOTE B (2373): creditedPence is what the invoice's credit notes took off (their totals, VAT included). */
export type StageInvoiceFact = { id: string; number: string; totalPence: number; paidPence: number; creditedPence: number; balancePence: number; customerCreditPence: number;
 /** CW-34: the latest unreversed receipt day (YYYY-MM-DD), absent while nothing is paid. */
 lastPaidOn?: string };
export async function stageInvoiceFacts(client: Querier, tenantId: string, jobIds: readonly string[]): Promise<Map<string, StageInvoiceFact[]>> {
 const facts = new Map<string, StageInvoiceFact[]>();
 if (jobIds.length === 0) return facts;
 const present = (await client.query<{ present: boolean }>("SELECT to_regclass('app.v2_stage_invoice') IS NOT NULL AS present")).rows[0]?.present === true;
 if (!present) return facts;
 const credits = (await client.query<{ present: boolean }>("SELECT to_regclass('app.v2_stage_credit_note') IS NOT NULL AS present")).rows[0]?.present === true;
 const rows = (await client.query<any>(`SELECT s.job_id,s.id,s.invoice_number,s.total_pence,${credits
   ? "COALESCE((SELECT sum(c.total_pence) FROM app.v2_stage_credit_note c WHERE(c.tenant_id,c.stage_invoice_id)=(s.tenant_id,s.id)),0)"
   : "0"} credited_pence,
   COALESCE((SELECT sum(p.amount_pence) FROM app.v2_stage_invoice_payment p WHERE(p.tenant_id,p.job_id,p.stage_invoice_id)=(s.tenant_id,s.job_id,s.id)
    AND NOT EXISTS(SELECT 1 FROM app.v2_stage_invoice_payment_reversal x WHERE(x.tenant_id,x.payment_id)=(p.tenant_id,p.id))),0) paid_pence,
   (SELECT to_char(max(p.paid_on),'YYYY-MM-DD') FROM app.v2_stage_invoice_payment p WHERE(p.tenant_id,p.job_id,p.stage_invoice_id)=(s.tenant_id,s.job_id,s.id)
    AND NOT EXISTS(SELECT 1 FROM app.v2_stage_invoice_payment_reversal x WHERE(x.tenant_id,x.payment_id)=(p.tenant_id,p.id))) last_paid_on
  FROM app.v2_stage_invoice s WHERE s.tenant_id=$1 AND s.job_id=ANY($2::uuid[]) ORDER BY s.job_id,s.created_at,s.id`, [tenantId, jobIds])).rows;
 for (const row of rows) {
  const total = checkedPence(row.total_pence), paid = checkedPence(row.paid_pence), credited = checkedPence(row.credited_pence);
  if (credited > total) throw new Error("INVOICE_AMOUNT_INVALID");
  const charged = total - credited;
  const list = facts.get(row.job_id) ?? [];
  list.push({ id: row.id, number: row.invoice_number, totalPence: total, paidPence: paid, creditedPence: credited, balancePence: Math.max(0, charged - paid), customerCreditPence: Math.max(0, paid - charged), ...(row.last_paid_on ? { lastPaidOn: row.last_paid_on } : {}) });

  facts.set(row.job_id, list);
 }
 return facts;
}
function checkedPence(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000_000_000) throw new Error("INVOICE_AMOUNT_INVALID");
  return n;
}
/** SQL supplies a date string; custom pg date parsers may supply local midnight. */
function calendarDate(value: string | Date): string {
 if(typeof value === "string")return value.slice(0,10);
 return [value.getFullYear().toString().padStart(4,"0"),(value.getMonth()+1).toString().padStart(2,"0"),value.getDate().toString().padStart(2,"0")].join("-");
}
export function mapPracticeInvoice(row: any) {
  const total=checkedPence(row.total_pence), credited=checkedPence(row.credited_pence??0), paid=checkedPence(row.paid_pence??0), deducted=checkedPence(row.deducted_pence??0), debt=Math.max(0,total-credited-deducted);
  return {id:row.id,number:row.invoice_number,issuedOn:calendarDate(row.issued_date??row.issued_on),recipient:row.pilot_recipient??PLACEHOLDER_RECIPIENT,pdfSha256:row.pdf_sha256.trim(),finalAccountRevisionId:row.final_account_revision_id,sourceHash:row.source_hash.trim(),netPence:checkedPence(row.net_pence),taxPence:checkedPence(row.tax_pence),totalPence:total,balancePence:Math.max(0,debt-paid),customerCreditPence:Math.max(0,paid-debt),paidPence:paid,creditedPence:credited,deductedPence:deducted,delivery:"simulated_delivery" as const};
 }
export class PracticeInvoiceRepository {
 constructor(readonly pool: Pool) {}
 private map(row: any) { return mapPracticeInvoice(row); }
 async list(context:VerifiedTenantContext,jobId:string) {
  return withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT ${await practiceInvoiceColumns(db.$client)} FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 ORDER BY i.created_at,i.id`,[context.tenantId,jobId])).rows.map(row=>this.map(row)));
 }
 /** The job's final invoices and its stage invoices, read in one transaction so the job-level payment label sees one moment. */
 async listWithStages(context:VerifiedTenantContext,jobId:string) {
  return withTenant(this.pool,context,async db=>{
   const invoices=(await db.$client.query<any>(`SELECT ${await practiceInvoiceColumns(db.$client)} FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 ORDER BY i.created_at,i.id`,[context.tenantId,jobId])).rows.map(row=>this.map(row));
   return {invoices,stageInvoices:(await stageInvoiceFacts(db.$client,context.tenantId,[jobId])).get(jobId)??[]};
  });
 }
 async listForJobs(context:VerifiedTenantContext,jobIds:readonly string[],digest:string) {
  if(!/^[0-9a-f]{64}$/u.test(digest))throw new PracticeAccessError("UNAUTHENTICATED");
  if(jobIds.length===0)return [];
  return withTenant(this.pool,context,async db=>{
   // The owned job anchors the LEFT JOIN: an authorized empty group is a fact,
   // whereas absent ownership never manufactures an empty invoice list.
   const rows=(await db.$client.query<any>(`${practiceOwnedJobsSql("$2")}
    SELECT j.id group_job_id,${await practiceInvoiceColumns(db.$client)} FROM app.job j
    LEFT JOIN app.customer_invoice i ON(i.tenant_id,i.job_id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=$1 AND j.id=ANY($3::uuid[]) AND j.id IN(SELECT id FROM practice_owned_job)
    AND NOT EXISTS(SELECT 1 FROM app.sandbox_run r WHERE(r.tenant_id,r.job_id)=(j.tenant_id,j.id))
    ORDER BY j.id,i.created_at,i.id`,[context.tenantId,digest,jobIds])).rows;
   const groups=new Map<string,ReturnType<PracticeInvoiceRepository["map"]>[]>();
   for(const row of rows){
    const invoices=groups.get(row.group_job_id)??[];
    if(row.id!==null)invoices.push(this.map(row));
    groups.set(row.group_job_id,invoices);
   }
   if(jobIds.some(id=>!groups.has(id)))throw new PracticeAccessError("NOT_FOUND");
   const stages=await stageInvoiceFacts(db.$client,context.tenantId,[...groups.keys()]);
   return [...groups].map(([jobId,invoices])=>({jobId,invoices,stageInvoices:stages.get(jobId)??[]}));
  });
 }
 async issue(context:VerifiedTenantContext,input:{jobId:string;finalAccountRevisionId:string;actorMembershipId:string;commandId:string;recipient:string;issuedOn:string}) {
  return withTenant(this.pool,context,async db=>{
   // Serialize repository issuers for this job, before checking any revision.
   // Command replays and already-issued revisions still go to the routine for
   // its original payload/authorization checks; they cannot create a new bill.
   await db.$client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::uuid::text,0))`,[context.tenantId,input.jobId]);
   const prior=(await db.$client.query<{rebill_blocked:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 AND i.final_account_revision_id<>$3
    AND i.total_pence>COALESCE((SELECT sum(c.amount_pence) FROM app.customer_credit_note c WHERE(c.tenant_id,c.invoice_id)=(i.tenant_id,i.id)),0)
   ) AND NOT EXISTS(SELECT 1 FROM app.command_receipt WHERE tenant_id=$1 AND command_id=$4)
   AND NOT EXISTS(SELECT 1 FROM app.customer_invoice WHERE tenant_id=$1 AND job_id=$2 AND final_account_revision_id=$3) AS rebill_blocked`,[context.tenantId,input.jobId,input.finalAccountRevisionId,input.commandId])).rows[0]!;
   if(prior.rebill_blocked)throw new Error("INVOICE_CORRECTION_OR_SUPPLEMENTARY_REQUIRED");
   const r=(await db.$client.query<any>(`SELECT * FROM app.issue_practice_customer_invoice($1,$2,$3,$4,$5,$6,$7::date)`,[context.tenantId,input.jobId,input.finalAccountRevisionId,input.actorMembershipId,input.commandId,input.recipient,input.issuedOn])).rows[0];
   const seen=(await db.$client.query(`SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND event_type='customer_invoice.synthetic_issued' AND payload->'references'->>'invoiceId'=$2`,[context.tenantId,r.invoice_id])).rowCount;
   if(!seen)await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"customer_invoice.synthetic_issued",subjectType:"job",subjectRef:input.jobId,payload:{references:{invoiceId:r.invoice_id,finalAccountRevisionId:input.finalAccountRevisionId},hashes:{pdfSha256:r.pdf_sha256,sourceHash:r.source_hash},classifications:{action:"commercial",delivery:"operational"}}}]);
   return this.map((await db.$client.query<any>(`SELECT ${await practiceInvoiceColumns(db.$client)} FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.id=$2`,[context.tenantId,r.invoice_id])).rows[0]);
  });
 }
 async artifact(context:VerifiedTenantContext,jobId:string,invoiceId:string) {
  return withTenant(this.pool,context,async db=>(await db.$client.query<{pdf_bytes:Buffer}>(`SELECT pdf_bytes FROM app.customer_invoice WHERE tenant_id=$1 AND job_id=$2 AND id=$3`,[context.tenantId,jobId,invoiceId])).rows[0]?.pdf_bytes??null);
 }
 async creditView(context:VerifiedTenantContext,jobId:string,invoiceId:string) {
  return withTenant(this.pool,context,async db=>{
   // Balance and history must share a statement snapshot under READ COMMITTED.
   const invoice=(await db.$client.query<any>(`SELECT i.*,${amounts},${await finalInvoiceDeductedColumn(db.$client)},COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id',c.id,'credit_number',c.credit_number,'net_pence',c.net_pence,
     'tax_pence',c.tax_pence,'total_pence',c.total_pence,'reason',c.reason,'pdf_sha256',c.pdf_sha256,
     'approved_at',c.approved_at,'source_invoice_hash',c.source_invoice_hash) ORDER BY c.created_at,c.id) FROM app.customer_credit_note c
    WHERE(c.tenant_id,c.job_id,c.invoice_id)=(i.tenant_id,i.job_id,i.id)
   ),'[]'::jsonb) credits FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 AND i.id=$3`,[context.tenantId,jobId,invoiceId])).rows[0];
   if(!invoice)throw new Error("INVOICE_NOT_FOUND");
   const credits=(invoice.credits as any[]).map(c=>({id:c.id,number:c.credit_number,netPence:Number(c.net_pence),taxPence:Number(c.tax_pence),totalPence:Number(c.total_pence),reason:c.reason,pdfSha256:c.pdf_sha256.trim(),approvedAt:new Date(c.approved_at).toISOString(),sourceInvoiceHash:c.source_invoice_hash.trim()}));
   return {invoice:this.map(invoice),credits};
  });
 }
 private async lockCredits(db:TenantTransaction,context:VerifiedTenantContext,invoiceId:string) {
  // The exact transaction lock used by the persisted credit issuer (0028).
  await db.$client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::uuid::text,0))`,[context.tenantId,invoiceId]);
 }
 private async creditAmounts(db:TenantTransaction,context:VerifiedTenantContext,input:{jobId:string;invoiceId:string;netPence:number}) {
  const row=(await db.$client.query<any>(`SELECT i.pdf_sha256,i.invoice_number,i.net_pence,i.tax_pence,i.total_pence,
   COALESCE((SELECT sum(c.amount_pence) FROM app.customer_credit_note c WHERE(c.tenant_id,c.invoice_id)=(i.tenant_id,i.id)),0) credited,
   COALESCE((SELECT -sum(c.net_pence) FROM app.customer_credit_note c WHERE(c.tenant_id,c.invoice_id)=(i.tenant_id,i.id)),0) credited_net,
   COALESCE((SELECT -sum(c.tax_pence) FROM app.customer_credit_note c WHERE(c.tenant_id,c.invoice_id)=(i.tenant_id,i.id)),0) credited_tax,
   ${await finalInvoiceDeductionColumns(db.$client)}
   FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 AND i.id=$3`,[context.tenantId,input.jobId,input.invoiceId])).rows[0];
  if(!row)throw new Error("INVOICE_NOT_FOUND");
  // CREDIT-NOTE A review P1: a V2 final invoice charged only what is left after its stage deductions; credits stop there
  // (2372's v2_credit_within_charged does the same in the database).
  if(BigInt(row.credited_net)+BigInt(input.netPence)>BigInt(row.net_pence)-BigInt(row.deducted_net??0))throw new Error("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
  // Independent net ceiling: split VAT rounding must never create principal.
  if(BigInt(row.credited_net)+BigInt(input.netPence)>BigInt(row.net_pence))throw new Error("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
  return row;
 }
 async previewCredit(context:VerifiedTenantContext,input:{jobId:string;invoiceId:string;netPence:number;reason:string}) {
  return withTenant(this.pool,context,async db=>{
   await this.lockCredits(db,context,input.invoiceId);
   const row=await this.creditAmounts(db,context,input);
   const amounts=creditFigures(row,input.netPence);
   return {previewHash:createHash("sha256").update(`${input.jobId}${input.invoiceId}${input.netPence}${row.credited}${row.pdf_sha256.trim()}`).digest("hex"),invoiceNumber:row.invoice_number,netPence:-input.netPence,taxPence:-amounts.tax,totalPence:-amounts.gross,reason:input.reason,availablePence:amounts.available};
  });
 }
 async issueCredit(context:VerifiedTenantContext,input:{jobId:string;invoiceId:string;actorMembershipId:string;commandId:string;netPence:number;reason:string;previewHash:string}) {
  // Preserve the early net-ceiling error in a separate, read-only preflight.
  // Release its invoice lock before the routine takes command -> invoice locks.
  // The routine alone authorizes replay and revalidates all amounts at issuance.
  await withTenant(this.pool,context,async db=>{
   await this.lockCredits(db,context,input.invoiceId);
   // Completed commands must reach the routine's exact replay/conflict check,
   // even when that original credit has since exhausted the available net.
   const replay=(await db.$client.query(`SELECT 1 FROM app.command_receipt WHERE tenant_id=$1 AND command_id=$2`,[context.tenantId,input.commandId])).rowCount;
   if(!replay)await this.creditAmounts(db,context,input);
  });
  return withTenant(this.pool,context,async db=>{
   const row=(await db.$client.query<any>(`SELECT * FROM app.issue_practice_customer_credit_note($1,$2,$3,$4,$5,$6,$7,$8)`,[context.tenantId,input.jobId,input.invoiceId,input.actorMembershipId,input.commandId,input.netPence,input.reason,input.previewHash])).rows[0];
   // CREDIT-NOTE A (2372): in the pilot the credit note is frozen as a plain document in the same transaction; a refused
   // copy rolls the credit back. A replay finds its copy already there.
   if(v2FeatureMode(process.env)==="pilot")await freezePilotCreditNote(db,context.tenantId,input.jobId,row.credit_note_id);
   const seen=(await db.$client.query(`SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND event_type='customer_credit_note.synthetic_approved' AND payload->'references'->>'creditNoteId'=$2`,[context.tenantId,row.credit_note_id])).rowCount;
   if(!seen)await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"customer_credit_note.synthetic_approved",subjectType:"job",subjectRef:input.jobId,payload:{references:{creditNoteId:row.credit_note_id,invoiceId:input.invoiceId,commandId:input.commandId},hashes:{pdfSha256:row.pdf_sha256,previewHash:input.previewHash},classifications:{action:"commercial",environment:"operational"}}}]);
   return {creditNoteId:row.credit_note_id,creditNumber:row.credit_number,pdfSha256:row.pdf_sha256.trim(),totalPence:Number(row.total_pence)};
  });
 }
 async receiptView(context:VerifiedTenantContext,jobId:string,invoiceId:string) {
  // One SQL statement means balances and their receipt history use one snapshot,
  // including when another connection records or reverses a payment concurrently.
  return withTenant(this.pool,context,async db=>{
   const row=(await db.$client.query<any>(`SELECT i.*,${amounts},${await finalInvoiceDeductedColumn(db.$client)},COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
     'id',p.id,'paidOn',to_char(p.paid_on,'YYYY-MM-DD'),'amountPence',p.amount_pence,
     'method',p.method,'reference',p.reference,'recordedAt',p.created_at,
     'reversal',CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object('id',r.id,'reason',r.reason,'reversedAt',r.created_at) END
    ) ORDER BY p.created_at,p.id)
    FROM app.customer_payment p LEFT JOIN app.customer_payment_reversal r ON(r.tenant_id,r.payment_id)=(p.tenant_id,p.id)
    WHERE p.tenant_id=i.tenant_id AND p.job_id=i.job_id AND p.invoice_id=i.id
   ),'[]'::jsonb) receipts FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.job_id=$2 AND i.id=$3`,[context.tenantId,jobId,invoiceId])).rows[0];
   if(!row)throw new Error("INVOICE_NOT_FOUND");
   return {invoice:this.map(row),receipts:row.receipts as Array<{id:string;paidOn:string;amountPence:number;method:string;reference:string;recordedAt:string;reversal:{id:string;reason:string;reversedAt:string}|null}>,eligibleRecoveryPrincipalPence:0 as const,baseCreditPence:0 as const};
  });
 }
 async recordReceipt(context:VerifiedTenantContext,input:{jobId:string;invoiceId:string;actorMembershipId:string;commandId:string;paidOn:string;amountPence:number;method:string;reference:string}) {
  return mapRequestBindingRefusal(withTenant(this.pool,context,async db=>{
   const row=(await db.$client.query<{payment_id:string}>(`SELECT * FROM app.record_practice_customer_receipt($1,$2,$3,$4,$5,$6::date,$7,$8,$9)`,[context.tenantId,input.jobId,input.invoiceId,input.actorMembershipId,input.commandId,input.paidOn,input.amountPence,input.method,input.reference])).rows[0]!;
   const seen=(await db.$client.query(`SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND event_type='customer_payment.synthetic_recorded' AND payload->'references'->>'paymentId'=$2`,[context.tenantId,row.payment_id])).rowCount;
   if(!seen)await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"customer_payment.synthetic_recorded",subjectType:"job",subjectRef:input.jobId,payload:{references:{paymentId:row.payment_id,invoiceId:input.invoiceId,commandId:input.commandId},classifications:{action:"financial",environment:"operational"}}}]);
   // Q74-D (jobguard_v2_local only): the V2 record of who recorded this receipt, in this transaction.
   await recordV2CloseOutActor(db,{event:"receipt",tenantId:context.tenantId,jobId:input.jobId,rowId:row.payment_id,commandId:input.commandId});
   return {paymentId:row.payment_id};
  }), () => Object.assign(new Error("FORBIDDEN"), { code: "42501" }));
 }
 async reverseReceipt(context:VerifiedTenantContext,input:{jobId:string;invoiceId:string;paymentId:string;actorMembershipId:string;commandId:string;reason:string}) {
  return withTenant(this.pool,context,async db=>{
   const row=(await db.$client.query<{reversal_id:string}>(`SELECT * FROM app.reverse_practice_customer_receipt($1,$2,$3,$4,$5,$6,$7)`,[context.tenantId,input.jobId,input.invoiceId,input.paymentId,input.actorMembershipId,input.commandId,input.reason])).rows[0]!;
   const seen=(await db.$client.query(`SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND event_type='customer_payment.synthetic_reversed' AND payload->'references'->>'reversalId'=$2`,[context.tenantId,row.reversal_id])).rowCount;
   if(!seen)await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"customer_payment.synthetic_reversed",subjectType:"job",subjectRef:input.jobId,payload:{references:{paymentId:input.paymentId,invoiceId:input.invoiceId,reversalId:row.reversal_id,commandId:input.commandId},classifications:{action:"financial",environment:"operational"}}}]);
   return {reversalId:row.reversal_id};
  });
 }
}
