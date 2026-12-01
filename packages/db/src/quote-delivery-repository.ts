import {createHash,randomUUID} from "node:crypto";
import type {Pool} from "pg";
import {attachCancellationKit,evaluateDraftQuote,quoteDocumentV1,renderQuotePdf,type QuoteLine} from "@jobguard/core";
import {ActionExecutor,reconcileOutbox,type OutboundAction,type OutboundAdapter,type SafeTelemetry} from "./outbox.js";
import {IssueQuoteMutation} from "./quote-document-repository.js";
import {assertQuoteScopeCoverage,lockQuoteScope} from "./quote-repository.js";
import {UserCommandDispatcher} from "./commands.js";
import {DEMO_MEMBERSHIP_ID} from "./demo-seed.js";
import {withTenant,type TenantTransaction,type VerifiedTenantContext} from "./tenant-context.js";import {firmProfileIssuer} from "./firm-profile-repository.js";

const synchronousFakeExecutions=new Map<string,Promise<void>>();
// Additive fields are optional for existing supplied views; repository responses populate both.
export type QuoteDeliveryView={documentId:string;reference?:string;documentVersion:number;quoteRevision:number;acceptedDocumentReferences?:Record<string,{reference:string;documentVersion:number}>;contentHash:string;recipient:string;status:"previewed"|"queued"|"simulated_delivery"|"outcome_unknown"|"cancelled";attempts:number;receiptCount:number;effects:{platformDebt:0;chargeAttempts:0;realExternalActions:0}};
// V2-C6: on the local V2 launcher a line excluded with a reason reaches the document's exclusions, in the
// editor's own wording ("description: reason"). The PDF prints each exclusion entry as one row of at most 84
// characters (the width it wraps included work to), so the text is wrapped at word boundaries into as many entries
// as it needs. A word longer than a row is split into row-sized pieces, so no entry passes the row width (and so
// never the document's 500-character entry limit); other words are not cut. Main's preview is unchanged.
export const V2_EXCLUSION_ROW_WIDTH=84;
export function v2ExclusionEntries(description:string,reason:string):string[]{
 const out:string[]=[];let row="";
 const words=`${description}: ${reason}`.split(/\s+/u).filter(Boolean)
  .flatMap(word=>word.length>V2_EXCLUSION_ROW_WIDTH?word.match(new RegExp(`.{1,${V2_EXCLUSION_ROW_WIDTH}}`,"gsu"))??[]:[word]);
 for(const word of words){
  if(row&&`${row} ${word}`.length>V2_EXCLUSION_ROW_WIDTH){out.push(row);row=word;}else row=row?`${row} ${word}`:word;
 }
 if(row)out.push(row);
 return out;
}
async function v2Exclusions(db:TenantTransaction,quoteRevisionId:string){
 if(process.env.JOBGUARD_LOCAL_V2!=="1")return [];
 const rows=(await db.$client.query<{description:string;exclusion_reason:string}>(`SELECT description,exclusion_reason FROM app.quote_line
  WHERE quote_revision_id=$1 AND NOT included AND nullif(exclusion_reason,'') IS NOT NULL ORDER BY ordinal`,[quoteRevisionId])).rows;
 return rows.flatMap(row=>v2ExclusionEntries(row.description,row.exclusion_reason));
}
// The exclusions a document of this revision must list now. V2 lists only this quote's own excluded lines with their
// reasons, so a priced "Replace shelves" line is never also listed as excluded (desktop Codex P1 on f84ee361); the
// fixture's fixed line stays for the V1 practice journey.
const documentExclusions=async(db:TenantTransaction,quoteRevisionId:string)=>process.env.JOBGUARD_LOCAL_V2==="1"?await v2Exclusions(db,quoteRevisionId):["Replace shelves — not in this practice quote"];
// V2: the newest document of the job that was sent. Only that one can still be accepted (0743), so a sent document is
// reused only while it is the newest sent one (desktop Codex P1 on 86329aa0: after a later send to another recipient,
// reopening for the first makes a fresh preview to approve and send rather than one acceptance refuses).
async function newestSent(db:TenantTransaction,jobId:string){return Number((await db.$client.query(`SELECT coalesce(max(d.document_version),0) newest FROM app.quote_document_version d JOIN app.quote_send s ON (s.tenant_id,s.document_id)=(d.tenant_id,d.id) WHERE d.job_id=$1`,[jobId])).rows[0]?.newest??0);}
export class QuoteDeliveryRepository{
 constructor(private readonly pool:Pool){}
 async preview(context:VerifiedTenantContext,jobId:string,recipient:string,expectedRevision?:number){
  if(!recipient.endsWith(".invalid"))throw new Error("SYNTHETIC_RECIPIENT_REQUIRED");
  return withTenant(this.pool,context,async db=>{
   await lockQuoteScope(db,jobId);
   // Bind credentials first, then let the allocator lock firm and job before any
   // party/replay/version read. Reservation and immutable preview commit together.
   const reference=(await db.$client.query<{reference:string}>(`SELECT app.allocate_quote_job_reference($1) AS reference`,[jobId])).rows[0]!.reference;
   const parties=(await db.$client.query(`SELECT app.require_current_job_parties($1,$2) AS snapshot`,[context.tenantId,jobId])).rows[0]?.snapshot;
   if(!parties)throw new Error("JOB_PARTIES_REQUIRED");
   const r=(await db.$client.query<any>(`SELECT qr.*,coalesce(json_agg(json_build_object('id',ql.id,'scopeItemId',ql.scope_item_id,'scopeRevisionId',ql.scope_revision_id,'description',ql.description,'origin',ql.origin,'included',ql.included,'exclusionReason',ql.exclusion_reason,'quantity',ql.quantity_decimal,'unit',ql.unit,'unitRatePence',ql.unit_rate_pence,'discountPercent',ql.discount_decimal,'taxTreatment',ql.tax_treatment,'rateProvenance',ql.rate_provenance,'category',ql.category,'region',ql.region) ORDER BY ql.ordinal) FILTER(WHERE ql.included),'[]') lines FROM app.quote_revision qr JOIN app.quote_draft qd ON(qd.tenant_id,qd.current_revision_id)=(qr.tenant_id,qr.id) LEFT JOIN app.quote_line ql ON(ql.tenant_id,ql.quote_revision_id)=(qr.tenant_id,qr.id) WHERE qr.job_id=$1 AND qr.issuable=true GROUP BY qr.tenant_id,qr.id`,[jobId])).rows[0];
   // The same code as the coverage refusal (quote-repository), so callers can read it the same way.
   if(!r)throw Object.assign(new Error("QUOTE_NOT_ISSUABLE"),{code:"QUOTE_NOT_ISSUABLE"});
   // A caller that names the revision it shows (the V2 editor) gets a refusal when another tab saved since, so it
   // never pairs a newer document with the prices it still displays. The refusal rolls back the reference too.
   if(expectedRevision!==undefined&&Number(r.revision)!==expectedRevision)throw Object.assign(new Error("QUOTE_CHANGED"),{code:"QUOTE_CHANGED"});
   await assertQuoteScopeCoverage(db,context.tenantId,jobId,r.id);
   const exclusions=await documentExclusions(db,r.id);
   const lines=(r.lines as QuoteLine[]).map(line=>({scopeItemId:line.scopeItemId,description:line.description,quantity:line.quantity,unit:line.unit,netPence:evaluateDraftQuote({currency:r.currency,taxPolicyVersion:r.tax_policy_version,lines:[line]}).totals.net.pence}));
   if(lines.reduce((total,line)=>total+line.netPence,0)!==Number(r.net_pence))throw new Error("QUOTE_LINE_TOTALS_MISMATCH");
   const issuer=await firmProfileIssuer(db,jobId);
   const maximum=Number((await db.$client.query(`SELECT coalesce(max(document_version),0) maximum FROM app.quote_document_version WHERE job_id=$1`,[jobId])).rows[0]?.maximum??0);
   // A document already sent is immutable: a preview of the same revision returns it even if this version would list
   // other exclusions, so its customer's acceptance can still be recorded against its own id and hash (desktop Codex P1
   // on 107aebfd: a quote sent before the exclusions change). Editing the quote makes a new revision and a new document.
   // V2 sends only the job's newest document, so a V2 preview reuses a document only while it is the newest one
   // (after a preview for another recipient, going back makes a new document rather than an unsendable old one).
   // A document already sent stays reusable while it is the newest sent one: its acceptance is recorded against it, and
   // nothing is sent again (desktop Codex P1 on 844748a1: an unsent preview for another recipient must not hide the
   // quote the customer received). See newestSent for a later send to someone else.
   const old=(await db.$client.query<any>(`SELECT id,content_hash,snapshot,document_version,EXISTS(SELECT FROM app.quote_send s WHERE (s.tenant_id,s.document_id)=(quote_document_version.tenant_id,quote_document_version.id)) sent FROM app.quote_document_version WHERE job_id=$1 AND quote_revision_id=$2 AND customer->>'email'=$3 AND parties_snapshot->>'bindingId'=$4 AND reference=$5 ORDER BY document_version DESC LIMIT 1`,[jobId,r.id,recipient,parties.bindingId,reference])).rows[0];
   if(old){const document=quoteDocumentV1.parse(old.snapshot),pdf=renderQuotePdf(document),hash=createHash("sha256").update(pdf).digest("hex");if(old.content_hash!==hash)throw new Error("QUOTE_CHANGED");if((process.env.JOBGUARD_LOCAL_V2!=="1"||Number(old.document_version)===(old.sent?await newestSent(db,jobId):maximum))&&JSON.stringify(document.issuer)===JSON.stringify(issuer)&&(old.sent||JSON.stringify(document.exclusions)===JSON.stringify(exclusions))&&document.lines.length===lines.length&&document.lines.every((line,index)=>line.netPence===lines[index]!.netPence))return{documentId:old.id,document,hash,pdf};}
   const documentVersion=Math.max(r.revision,maximum+1);
   const document=quoteDocumentV1.parse(attachCancellationKit({jobParties:parties,schemaVersion:"quote-document.v1",documentVersion,reference,quoteRevisionId:r.id,currency:"GBP",issuer,customer:{name:parties.customer.name,address:[...parties.site.addressLines,parties.site.town,parties.site.postcode],email:recipient},lines,exclusions,qualifications:["Synthetic fixture only; subject to clear site access"],subtotalPence:Number(r.subtotal_pence),discountPence:Number(r.discount_pence),netPence:Number(r.net_pence),taxPence:Number(r.tax_pence),totalPence:Number(r.total_pence)},process.env.JOBGUARD_ENV));
   const pdf=renderQuotePdf(document),hash=createHash("sha256").update(pdf).digest("hex");
   const id=randomUUID();await db.$client.query(`INSERT INTO app.quote_document_version(id,tenant_id,job_id,quote_revision_id,document_version,reference,content_hash,object_key,object_version_id,pdf_byte_length,issuer,customer,snapshot)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[id,context.tenantId,jobId,r.id,document.documentVersion,document.reference,hash,`runtime/quotes/${id}.pdf`,hash,pdf.byteLength,JSON.stringify(document.issuer),JSON.stringify(document.customer),JSON.stringify(document)]);return{documentId:id,document,hash,pdf};
  });
 }
 async issue(context:VerifiedTenantContext,jobId:string,input:{documentId:string;contentHash:string;recipient:string;commandId:string}){
  // A preview names the customer and site it froze. If the job's binding has since changed, that document is out of date: it cannot be sent and a new preview must be made and approved.
  const artifact=await withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT d.content_hash,d.document_version,d.snapshot,d.parties_snapshot->>'bindingId' AS binding_id,(SELECT x.binding_id::text FROM app.job_party_current x WHERE x.tenant_id=d.tenant_id AND x.job_id=d.job_id) AS current_binding_id FROM app.quote_document_version d WHERE d.id=$1 AND d.job_id=$2`,[input.documentId,jobId])).rows[0]);if(!artifact||!artifact.binding_id||artifact.binding_id!==artifact.current_binding_id)throw new Error("QUOTE_CHANGED");
  const authorizationId=randomUUID(),outboxActionId=randomUUID();const dispatcher=new UserCommandDispatcher(this.pool);
  const mutation=new IssueQuoteMutation({tenantId:context.tenantId,jobId,documentId:input.documentId,outboxActionId,recipients:[input.recipient],immutableContent:new TextDecoder().decode(renderQuotePdf(quoteDocumentV1.parse(artifact.snapshot)))});
  const expectedIssuer=quoteDocumentV1.parse(artifact.snapshot).issuer;
  let currentIssuer=expectedIssuer;
  await dispatcher.dispatch(context,{version:"command.v1",commandId:input.commandId,commandType:"quote.send",semanticKey:`quote-send:${input.documentId}`,actorMembershipId:DEMO_MEMBERSHIP_ID,subjectType:"quote_document",subjectRef:input.documentId,authorizationId,action:{actionType:"quote.send",recipient:JSON.stringify([input.recipient]),contentHash:input.contentHash,aggregateRevision:artifact.document_version,amountPence:null,currency:null,policyVersion:"free-quote-send.v1",expiresAt:new Date(Date.now()+3600_000)}},{
   lock:async(db,command)=>{
    await mutation.lock(db,command);
    // Check the immutable send under its existing replay lock, before receipt reuse.
    const prior=(await db.$client.query<{content_hash:string;recipients:string[]}>(`SELECT content_hash,recipients FROM app.quote_send WHERE job_id=$1 AND document_id=$2`,[jobId,input.documentId])).rows[0];
    if(prior&&(prior.content_hash!==input.contentHash||JSON.stringify(prior.recipients)!==JSON.stringify([input.recipient])))throw new Error("COMMAND_CONFLICT");
    if(artifact.content_hash!==input.contentHash||artifact.snapshot.customer.email!==input.recipient)throw new Error("QUOTE_CHANGED");
    // V2: a first send must be of the draft's current revision and its newest document, checked under the draft row lock
    // that saving takes, so a tab still holding an older preview can't send a price another tab has replaced, nor a PDF a
    // later preview of the same revision replaced (an exclusion added). A replay of a send is unchanged.
    if(!prior&&process.env.JOBGUARD_LOCAL_V2==="1"){
     const current=(await db.$client.query<{id:string|null;newest:number|null}>(`SELECT current_revision_id::text AS id,(SELECT max(d.document_version) FROM app.quote_document_version d WHERE d.tenant_id=$1 AND d.job_id=$2) AS newest FROM app.quote_draft WHERE tenant_id=$1 AND job_id=$2 FOR UPDATE`,[context.tenantId,jobId])).rows[0];
     const sent=quoteDocumentV1.parse(artifact.snapshot);
     if(current?.id!==sent.quoteRevisionId||Number(current?.newest)!==Number(artifact.document_version))throw new Error("QUOTE_CHANGED");
     // A document made before its revision's exclusions reached V2 PDFs (an unsent pre-upgrade preview) is refused too.
     if(JSON.stringify(sent.exclusions)!==JSON.stringify(await documentExclusions(db,sent.quoteRevisionId)))throw new Error("QUOTE_CHANGED");
    }
    if(!prior)currentIssuer=await firmProfileIssuer(db,jobId,expectedIssuer);
   },
   mutate:async(db,command)=>{
    const result=await mutation.mutate(db,command);
    // Preserve existing refusals first; a changed issuer rolls back every provisional send effect.
    if(JSON.stringify(expectedIssuer)!==JSON.stringify(currentIssuer))throw new Error("QUOTE_CHANGED");
    return result;
   },
  });return this.view(context,jobId,input.documentId);
 }
 async view(context:VerifiedTenantContext,jobId:string,documentId?:string):Promise<QuoteDeliveryView|null>{
  return withTenant(this.pool,context,async db=>{
   const r=(await db.$client.query<any>(`SELECT d.id,d.reference,d.document_version,qr.revision quote_revision,d.content_hash,d.customer,s.id send_id,o.id outbox_id,o.status,(SELECT count(*)::int FROM app.action_attempt a WHERE a.action_id=o.id) attempts
    FROM app.quote_document_version d
    JOIN app.quote_revision qr ON(qr.tenant_id,qr.job_id,qr.id)=(d.tenant_id,d.job_id,d.quote_revision_id)
    LEFT JOIN app.quote_send s ON(s.tenant_id,s.document_id)=(d.tenant_id,d.id)
    LEFT JOIN app.action_outbox o ON(o.tenant_id,o.id)=(s.tenant_id,s.outbox_action_id)
    WHERE d.tenant_id=$1 AND d.job_id=$2 AND ($3::uuid IS NULL OR d.id=$3) ORDER BY d.document_version DESC LIMIT 1`,[context.tenantId,jobId,documentId??null])).rows[0];
   if(!r)return null;
   // Acceptance labels must follow the accepted document, even after a newer
   // preview exists. This projection reads facts without changing acceptance.
   const accepted=(await db.$client.query<{id:string;reference:string;document_version:number}>(`SELECT DISTINCT d.id,d.reference,d.document_version
    FROM app.job j JOIN app.quote_acceptance a ON(a.tenant_id,a.job_id,a.document_id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
    JOIN app.quote_document_version d ON(d.tenant_id,d.job_id,d.id)=(a.tenant_id,a.job_id,a.document_id)
    WHERE j.tenant_id=$1 AND j.id=$2`,[context.tenantId,jobId])).rows;
   const acceptedDocumentReferences=Object.fromEntries(accepted.map(d=>[d.id,{reference:d.reference,documentVersion:d.document_version}]));
   const status=r.status==null?"previewed":r.status==="succeeded"?"simulated_delivery":r.status==="outcome_unknown"?"outcome_unknown":r.status==="cancelled"?"cancelled":"queued";
   return{documentId:r.id,reference:r.reference,documentVersion:r.document_version,quoteRevision:r.quote_revision,acceptedDocumentReferences,contentHash:r.content_hash,recipient:r.customer.email,status,attempts:r.attempts??0,receiptCount:r.status==="succeeded"?1:0,effects:{platformDebt:0,chargeAttempts:0,realExternalActions:0}};
  });
 }
 async pdf(context:VerifiedTenantContext,jobId:string,id:string){return withTenant(this.pool,context,async db=>{const r=(await db.$client.query<any>(`SELECT snapshot,content_hash,document_version FROM app.quote_document_version WHERE job_id=$1 AND id=$2`,[jobId,id])).rows[0];if(!r)throw new Error("NOT_FOUND");return{pdf:renderQuotePdf(quoteDocumentV1.parse(r.snapshot)),hash:r.content_hash,version:r.document_version};});}
 async execute(context:VerifiedTenantContext,jobId:string,documentId:string,mode:"success"|"timeout"|"reconcile"){
  const id=await withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT o.id FROM app.action_outbox o JOIN app.quote_send s ON(s.tenant_id,s.outbox_action_id)=(o.tenant_id,o.id) WHERE s.job_id=$1 AND s.document_id=$2 ORDER BY s.issued_at DESC LIMIT 1`,[jobId,documentId])).rows[0]?.id);if(!id)throw new Error("NOT_FOUND");
  const adapter:OutboundAdapter={name:"fake_quote_delivery",supportsProviderDeduplication:true,deliver:async(_a:Readonly<OutboundAction>)=>mode==="timeout"?{kind:"outcome_unknown",code:"FAKE_TIMEOUT_AFTER_ACCEPTANCE"}:{kind:"succeeded",providerReference:`fake-receipt:${id}`},reconcile:async()=>"succeeded"};
  if(mode==="reconcile")await reconcileOutbox(this.pool,context,id,adapter);else{let execution=synchronousFakeExecutions.get(id);if(!execution){execution=new ActionExecutor(this.pool,new Map([[adapter.name,adapter]]),{emit:()=>{}} satisfies SafeTelemetry).execute(context,id).then(()=>undefined);synchronousFakeExecutions.set(id,execution);execution.finally(()=>synchronousFakeExecutions.delete(id)).catch(()=>undefined);}await execution;}
  let view=await this.view(context,jobId,documentId);if(mode==="success"&&view?.status==="queued"){await new ActionExecutor(this.pool,new Map([[adapter.name,adapter]]),{emit:()=>{}} satisfies SafeTelemetry).execute(context,id);view=await this.view(context,jobId,documentId);}if(mode==="success"&&view?.status==="queued")throw new Error("FAKE_EXECUTOR_DID_NOT_ADVANCE");return view;
 }
}
