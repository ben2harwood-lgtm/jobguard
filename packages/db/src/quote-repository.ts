import {createHash,randomUUID} from "node:crypto";
import type {Pool,PoolClient} from "pg";
import {evaluateDraftQuote,NOT_VAT_REGISTERED,v2FeatureMode,quoteLineV1,quoteSectionV1,quoteSectionsProblem,type QuoteBlocker,type QuoteLine,type QuoteSection} from "@jobguard/core";
import {withTenant,type TenantTransaction,type VerifiedTenantContext} from "./tenant-context.js";
import {appendAuditBatch} from "./audit.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";
// Persisted issuable flags predate coverage validation and cannot authorize a new document/send.
// V2-C6: one lock per job, shared by line adds and by every quote preview, document and send. Each takes it
// first in its transaction, before any job row lock, so the coverage check below sees every line confirmed before
// it, and an add waits for (then refuses after) a send. Only line adds contend for it, so elsewhere it never waits.
export const QUOTE_SCOPE_LOCK_SQL="SELECT pg_advisory_xact_lock(hashtext('v2_quote_add_line:' || lower($1::text)))";
export async function lockQuoteScope(db:TenantTransaction,jobId:string){await db.$client.query(QUOTE_SCOPE_LOCK_SQL,[jobId]);}
export async function assertQuoteScopeCoverage(db:TenantTransaction,tenantId:string,jobId:string,quoteRevisionId:string){
 const missing=(await db.$client.query<{scope_item_id:string}>(`SELECT si.id AS scope_item_id FROM app.scope_identity si
  WHERE si.tenant_id=$1 AND si.job_id=$2 AND si.state='confirmed' AND NOT EXISTS(
   SELECT 1 FROM app.quote_line ql WHERE (ql.tenant_id,ql.job_id,ql.scope_item_id)=(si.tenant_id,si.job_id,si.id)
    AND ql.quote_revision_id=$3 AND (ql.included OR nullif(ql.exclusion_reason,'') IS NOT NULL)) ORDER BY si.id`,[tenantId,jobId,quoteRevisionId])).rows;
 if(missing.length){const blockers:QuoteBlocker[]=missing.map(item=>({code:"missing_scope",scopeItemId:item.scope_item_id,message:"Include this confirmed scope item or record an explicit exclusion before issue."}));throw Object.assign(new Error("QUOTE_NOT_ISSUABLE"),{code:"QUOTE_NOT_ISSUABLE",blockers});}
}
export class QuoteConflictError extends Error{readonly code="QUOTE_REVISION_CONFLICT";}
export class QuoteScopeRevisionError extends Error{readonly code="QUOTE_SCOPE_REVISION_MISMATCH";constructor(){super("QUOTE_SCOPE_REVISION_MISMATCH");}}
export class QuoteLayoutError extends Error{readonly code="QUOTE_LAYOUT_INVALID";}export class QuoteAmountError extends Error{readonly code="QUOTE_AMOUNT_OUT_OF_RANGE";}
export class QuoteRepository{constructor(private readonly pool:Pool){}
async saveDraft(context:VerifiedTenantContext,input:{jobId:string;draftId:string;expectedRevision:number;currency:string;taxPolicyVersion:string;lines:unknown[];sections?:unknown[]|undefined;blockingQuestions?:string[];effectiveAt:Date;actorRef?:string}){let lines=input.lines.map(x=>quoteLineV1.parse(x));
// V2-SQ-E: rooms are a local V2 display choice, checked against the included lines before anything is written.
const sections=input.sections?.length?input.sections.map(x=>quoteSectionV1.parse(x)):null;
if(sections){if(process.env.JOBGUARD_LOCAL_V2!=="1")throw new QuoteLayoutError("QUOTE_LAYOUT_LOCAL_V2_ONLY");const problem=quoteSectionsProblem(sections,lines.filter(line=>line.included).map(line=>line.scopeItemId));if(problem)throw new QuoteLayoutError(problem);}
let result=evaluateDraftQuote({...input,lines});if(result.amountProblem)throw new QuoteAmountError("QUOTE_AMOUNT_OUT_OF_RANGE");return withTenant(this.pool,context,async db=>{
// Q97: the job's quote scope lock first, as a line add takes it, so the confirmed scope read below can't miss a line
// an add is confirming at the same moment and save issuable=true without it.
await lockQuoteScope(db,input.jobId);
// CW-11c (V2 only): every line is priced with the job's VAT mode, whatever the screen sent. A registration recorded
// after this read applies from the next save; the send step re-checks the saved quote against the firm's answer.
if(process.env.JOBGUARD_LOCAL_V2==="1"){const treatment=await v2QuoteTaxTreatment(db.$client,input.jobId);lines=lines.map(line=>({...line,taxTreatment:treatment}));result=evaluateDraftQuote({...input,lines,allowNotVatRegistered:true});if(result.amountProblem)throw new QuoteAmountError("QUOTE_AMOUNT_OUT_OF_RANGE");}

// Scope revisions are immutable. Check their tenant/job/item relationship before any draft, observation or audit write.
const sources=(await db.$client.query<{id:string;scope_item_id:string}>(`SELECT id,scope_item_id FROM app.scope_revision WHERE tenant_id=$1 AND job_id=$2 AND id=ANY($3::uuid[])`,[context.tenantId,input.jobId,lines.map(line=>line.scopeRevisionId)])).rows;
if(lines.some(line=>!sources.some(source=>source.id===line.scopeRevisionId&&source.scope_item_id===line.scopeItemId)))throw new QuoteScopeRevisionError();
const confirmed=(await db.$client.query<{scope_item_id:string;description:string}>(`SELECT si.id scope_item_id,sr.description FROM app.scope_identity si JOIN LATERAL(SELECT description FROM app.scope_revision r WHERE (r.tenant_id,r.job_id,r.scope_item_id)=(si.tenant_id,si.job_id,si.id) ORDER BY revision DESC LIMIT 1)sr ON true WHERE si.tenant_id=$1 AND si.job_id=$2 AND si.state='confirmed'`,[context.tenantId,input.jobId])).rows;
for(const item of confirmed){if(!lines.some(line=>line.scopeItemId===item.scope_item_id)){result.blockers.push({code:"missing_scope",scopeItemId:item.scope_item_id,message:`Include ${item.description} or record an explicit exclusion before issue.`});result.coverage.unpricedCaptured.push({scopeItemId:item.scope_item_id,description:item.description});}}
result.issuable=result.blockers.length===0;
const draft=(await db.$client.query<{id:string;revision:number;current_revision_id:string|null}>(`SELECT id,revision,current_revision_id FROM app.quote_draft WHERE tenant_id=$1 AND job_id=$2 FOR UPDATE`,[context.tenantId,input.jobId])).rows[0];if(draft&&(draft.id!==input.draftId||draft.revision!==input.expectedRevision))throw new QuoteConflictError("The quote changed; reconcile before saving");if(!draft){if(input.expectedRevision!==0)throw new QuoteConflictError("The quote revision is stale");await db.$client.query(`INSERT INTO app.quote_draft(id,tenant_id,job_id)VALUES($1,$2,$3)`,[input.draftId,context.tenantId,input.jobId]);}const revision=input.expectedRevision+1,id=randomUUID(),t=result.totals;await db.$client.query(`INSERT INTO app.quote_revision(id,tenant_id,job_id,quote_draft_id,revision,previous_revision_id,currency,tax_policy_version,subtotal_pence,discount_pence,net_pence,tax_pence,total_pence,issuable,blockers)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,[id,context.tenantId,input.jobId,input.draftId,revision,draft?.current_revision_id??null,input.currency,input.taxPolicyVersion,t.subtotal.pence,t.discount.pence,t.net.pence,t.tax.pence,t.total.pence,result.issuable,JSON.stringify(result.blockers)]);for(const[index,line]of lines.entries())await this.insertLine(db.$client,context.tenantId,input.jobId,id,line,index+1,input.effectiveAt);if(sections)await this.insertSections(db.$client,context.tenantId,input.jobId,id,sections);await db.$client.query(`UPDATE app.quote_draft SET current_revision_id=$3,revision=$4,updated_at=transaction_timestamp() WHERE tenant_id=$1 AND id=$2`,[context.tenantId,input.draftId,id,revision]);
if (process.env.JOBGUARD_LOCAL_V2 === "1" && draft?.current_revision_id) {
  await new WorkPlanRepository(this.pool).refreshDraft(db.$client, [context.tenantId, input.jobId, id], draft.current_revision_id);
}
await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:input.actorRef??"synthetic-builder",eventType:"quote.draft.saved",subjectType:"quote",subjectRef:id,payload:{references:{jobId:input.jobId,draftId:input.draftId,revision:String(revision)},hashes:{content:createHash("sha256").update(JSON.stringify(lines)).digest("hex")},classifications:{kind:"commercial"}}}]);return{id,revision,previousRevisionId:draft?.current_revision_id??null,...result};});}
async readWorkspace(context:VerifiedTenantContext,jobId:string){return withTenant(this.pool,context,async db=>{const scope=(await db.$client.query<any>(`SELECT si.id scope_item_id,sr.id scope_revision_id,sr.description,sr.quantity_decimal,sr.unit,sr.unit_price_pence FROM app.scope_identity si JOIN LATERAL(SELECT * FROM app.scope_revision r WHERE (r.tenant_id,r.job_id,r.scope_item_id)=(si.tenant_id,si.job_id,si.id) ORDER BY revision DESC LIMIT 1)sr ON true WHERE si.tenant_id=$1 AND si.job_id=$2 AND si.state='confirmed' ORDER BY sr.created_at,sr.id`,[context.tenantId,jobId])).rows;const head=(await db.$client.query<any>(`SELECT qd.id draft_id,qd.revision,qd.current_revision_id FROM app.quote_draft qd WHERE qd.tenant_id=$1 AND qd.job_id=$2`,[context.tenantId,jobId])).rows[0]??null;const revisions=(await db.$client.query<any>(`SELECT qr.*,coalesce(json_agg(json_build_object('id',ql.id,'scopeItemId',ql.scope_item_id,'scopeRevisionId',ql.scope_revision_id,'description',ql.description,'origin',ql.origin,'included',ql.included,'exclusionReason',ql.exclusion_reason,'quantity',ql.quantity_decimal,'unit',ql.unit,'unitRatePence',ql.unit_rate_pence,'discountPercent',ql.discount_decimal,'taxTreatment',ql.tax_treatment,'rateProvenance',ql.rate_provenance,'category',ql.category,'region',ql.region) ORDER BY ql.ordinal) FILTER(WHERE ql.id IS NOT NULL),'[]') lines FROM app.quote_revision qr LEFT JOIN app.quote_line ql ON(ql.tenant_id,ql.quote_revision_id)=(qr.tenant_id,qr.id) WHERE qr.tenant_id=$1 AND qr.job_id=$2 GROUP BY qr.tenant_id,qr.id ORDER BY qr.revision`,[context.tenantId,jobId])).rows;const layouts=process.env.JOBGUARD_LOCAL_V2==="1"?await readQuoteSections(db.$client,context.tenantId,revisions.map((x:any)=>x.id)):new Map<string,QuoteSection[]>();/* CW-11c (V2 only): the treatment new lines are priced with, so the editor's totals match what a save will store. */const taxTreatment=process.env.JOBGUARD_LOCAL_V2==="1"?await v2QuoteTaxTreatment(db.$client,jobId):undefined;return{...(taxTreatment?{taxTreatment}:{}),scope:scope.map((x:any)=>({scopeItemId:x.scope_item_id,scopeRevisionId:x.scope_revision_id,description:x.description,quantity:x.quantity_decimal,unit:x.unit,unitRatePence:x.unit_price_pence===null?null:Number(x.unit_price_pence)})),draft:head?{id:head.draft_id,revision:head.revision,currentRevisionId:head.current_revision_id}:null,revisions:revisions.map((x:any)=>({id:x.id,revision:x.revision,previousRevisionId:x.previous_revision_id,netPence:Number(x.net_pence),taxPence:Number(x.tax_pence),totalPence:Number(x.total_pence),issuable:x.issuable,blockers:x.blockers,lines:x.lines.map((l:any)=>({...l,unitRatePence:l.unitRatePence===null?null:Number(l.unitRatePence)})),...(layouts.has(x.id)?{sections:layouts.get(x.id)}:{})}))};});}
private async insertSections(client:PoolClient,tenant:string,job:string,revision:string,sections:readonly QuoteSection[]){for(const[index,section]of sections.entries())for(const scopeItemId of section.scopeItemIds)await client.query(`INSERT INTO app.v2_quote_section(tenant_id,job_id,quote_revision_id,scope_item_id,room_name,room_order,display_mode)VALUES($1,$2,$3,$4,$5,$6,$7)`,[tenant,job,revision,scopeItemId,section.name,index+1,section.mode]);}
private async insertLine(client:PoolClient,tenant:string,job:string,revision:string,line:QuoteLine,ordinal:number,effectiveAt:Date){await client.query(`INSERT INTO app.quote_line(id,tenant_id,job_id,quote_revision_id,scope_item_id,scope_revision_id,origin,description,included,exclusion_reason,quantity_decimal,unit,unit_rate_pence,discount_decimal,tax_treatment,rate_provenance,category,region,ordinal)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,[randomUUID(),tenant,job,revision,line.scopeItemId,line.scopeRevisionId,line.origin,line.description,line.included,line.exclusionReason,line.quantity,line.unit,line.unitRatePence,line.discountPercent,line.taxTreatment,line.rateProvenance,line.category,line.region,ordinal]);if(line.included&&line.quantity&&line.unit&&line.unitRatePence!==null&&line.rateProvenance)await client.query(`INSERT INTO app.rate_book_observation(id,tenant_id,job_id,scope_item_id,source_scope_revision_id,unit,rate_principal_pence,currency,tax_basis,category,region,effective_at,provenance)VALUES($1,$2,$3,$4,$5,$6,$7,'GBP',$8,$9,$10,$11,$12) ON CONFLICT(tenant_id,source_scope_revision_id,unit,rate_principal_pence,tax_basis) DO NOTHING`,[randomUUID(),tenant,job,line.scopeItemId,line.scopeRevisionId,line.unit,line.unitRatePence,line.taxTreatment,line.category,line.region,effectiveAt,line.rateProvenance]);}}

/** V2-SQ-E: the stored rooms of each revision, in room order and each room's lines in quote order. A revision with no rows has no entry. */
export async function readQuoteSections(client:PoolClient,tenantId:string,revisionIds:readonly string[]):Promise<Map<string,QuoteSection[]>>{
 const layouts=new Map<string,QuoteSection[]>();if(!revisionIds.length)return layouts;
 const rows=(await client.query<{quote_revision_id:string;room_name:string;display_mode:QuoteSection["mode"];scope_item_id:string}>(`SELECT s.quote_revision_id,s.room_name,s.display_mode,s.scope_item_id FROM app.v2_quote_section s
  JOIN app.quote_line l ON (l.tenant_id,l.quote_revision_id,l.scope_item_id)=(s.tenant_id,s.quote_revision_id,s.scope_item_id)
  WHERE s.tenant_id=$1 AND s.quote_revision_id=ANY($2::uuid[]) ORDER BY s.quote_revision_id,s.room_order,l.ordinal`,[tenantId,revisionIds])).rows;
 for(const row of rows){const rooms=layouts.get(row.quote_revision_id)??[];let room=rooms.at(-1);if(!room||room.name!==row.room_name){room={name:row.room_name,mode:row.display_mode,scopeItemIds:[]};rooms.push(room);}room.scopeItemIds.push(row.scope_item_id);layouts.set(row.quote_revision_id,rooms);}
 return layouts;
}

/**
 * CW-11c (V2 only): the tax treatment a job's quote lines are priced with. Once the customer has accepted a quote the
 * job keeps its latest accepted quote's mode (one VAT mode per job, as Q152's invoices), even if the firm later changes its answer.
 * Before that it follows the firm's latest Q133 registration: "not VAT-registered" prices without VAT; registered, or no
 * answer yet, prices at the standard rate as before.
 */
export async function v2QuoteTaxTreatment(client:Pick<PoolClient,"query">,jobId:string):Promise<"standard_rate_20"|typeof NOT_VAT_REGISTERED>{
  const {rows:[accepted]}=await client.query<{no_vat:boolean}>(`SELECT COALESCE((d.snapshot->>'noVat')::boolean,false) no_vat FROM app.quote_acceptance a
    JOIN app.quote_document_version d ON(d.tenant_id,d.job_id,d.id)=(a.tenant_id,a.job_id,a.document_id) WHERE a.job_id=$1
    ORDER BY a.recorded_at DESC,a.id DESC LIMIT 1`,[jobId]);
  if(accepted)return accepted.no_vat?NOT_VAT_REGISTERED:"standard_rate_20";
  const {rows:[firm]}=await client.query<{registered:boolean}>("SELECT registered FROM app.v2_firm_vat_registration ORDER BY revision DESC LIMIT 1");
  return firm&&!firm.registered?NOT_VAT_REGISTERED:"standard_rate_20";
}

/**
 * CW-11c outside review (pilot only): whether the job's VAT mode rests on an answer, either an accepted quote or the firm's
 * own Q133 registration. Without one the mode above falls back to the standard rate, which a real firm may not charge, so
 * in pilot no quote is previewed or first sent until the builder has said whether they are VAT-registered.
 */
export async function assertV2QuoteVatAnswered(client:Pick<PoolClient,"query">,jobId:string):Promise<void>{
  if(v2FeatureMode(process.env)!=="pilot")return;
  const {rows:[known]}=await client.query<{known:boolean}>(`SELECT EXISTS(SELECT 1 FROM app.quote_acceptance a WHERE a.job_id=$1) OR EXISTS(SELECT 1 FROM app.v2_firm_vat_registration) AS known`,[jobId]);
  if(!known?.known)throw Object.assign(new Error("QUOTE_VAT_REGISTRATION_NEEDED"),{code:"QUOTE_VAT_REGISTRATION_NEEDED"});
}

