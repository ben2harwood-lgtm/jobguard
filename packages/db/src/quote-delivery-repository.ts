import {createHash,randomUUID} from "node:crypto";
import type {Pool} from "pg";
import {NOT_VAT_REGISTERED,QUOTE_PDF_LAYOUT,assertNoRoomTotalPriceWording,attachCancellationKit,evaluateDraftQuote,quoteDocumentV1,quoteNoVat,renderQuotePdf,type QuoteLine} from "@jobguard/core";
import {ActionExecutor,reconcileOutbox,type OutboundAction,type OutboundAdapter,type SafeTelemetry} from "./outbox.js";
import {IssueQuoteMutation} from "./quote-document-repository.js";
import {assertQuoteScopeCoverage,assertV2QuoteVatAnswered,lockQuoteScope,readQuoteSections,v2QuoteTaxTreatment} from "./quote-repository.js";
import {UserCommandDispatcher} from "./commands.js";
import {DEMO_MEMBERSHIP_ID} from "./demo-seed.js";
import {withTenant,type TenantTransaction,type VerifiedTenantContext} from "./tenant-context.js";import {firmProfileIssuer} from "./firm-profile-repository.js";

const synchronousFakeExecutions=new Map<string,Promise<void>>();/* #1132 review: V2 lists the saved revision's own exclusions and reasons. Fourth desktop review P2-6: preview and first send both read them here. */const revisionExclusions=(excluded:Array<{description:string;reason:string|null}>)=>process.env.JOBGUARD_LOCAL_V2==="1"?excluded.flatMap(x=>x.reason?v2ExclusionEntries(x.description,x.reason):exclusionRows(x.description)):["Replace shelves — not in this practice quote"];
// Additive fields are optional for existing supplied views; repository responses populate both.
export type QuoteDeliveryView={documentId:string;reference?:string;documentVersion:number;quoteRevision:number;acceptedDocumentReferences?:Record<string,{reference:string;documentVersion:number}>;contentHash:string;recipient:string;status:"previewed"|"queued"|"simulated_delivery"|"outcome_unknown"|"cancelled";attempts:number;receiptCount:number;effects:{platformDebt:0;chargeAttempts:0;realExternalActions:0}};
// V2-C6: on the local V2 launcher a line excluded with a reason reaches the document's exclusions, in the
// editor's own wording ("description: reason"). The PDF prints each exclusion entry as one row of at most 84
// characters (the width it wraps included work to), so the text is wrapped at word boundaries into as many entries
// as it needs. A word longer than a row is split into row-sized pieces, so no entry passes the row width (and so
// never the document's 500-character entry limit); other words are not cut. Main's preview is unchanged.
export const V2_EXCLUSION_ROW_WIDTH=84;
export function v2ExclusionEntries(description:string,reason:string):string[]{return exclusionRows(`${description}: ${reason}`);}
/** #1132 desktop review 7322681004 D-1: every V2 exclusion, with or without a reason, is cut into rows that fit the PDF. */
function exclusionRows(text:string):string[]{
 const out:string[]=[];let row="";
 const words=text.split(/\s+/u).filter(Boolean)
  .flatMap(word=>word.length>V2_EXCLUSION_ROW_WIDTH?word.match(new RegExp(`.{1,${V2_EXCLUSION_ROW_WIDTH}}`,"gsu"))??[]:[word]);
 for(const word of words){
  if(row&&`${row} ${word}`.length>V2_EXCLUSION_ROW_WIDTH){out.push(row);row=word;}else row=row?`${row} ${word}`:word;
 }
 if(row)out.push(row);
 return out;
}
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
   const r=(await db.$client.query<any>(`SELECT qr.*,coalesce(json_agg(json_build_object('id',ql.id,'scopeItemId',ql.scope_item_id,'scopeRevisionId',ql.scope_revision_id,'description',ql.description,'origin',ql.origin,'included',ql.included,'exclusionReason',ql.exclusion_reason,'quantity',ql.quantity_decimal,'unit',ql.unit,'unitRatePence',ql.unit_rate_pence,'discountPercent',ql.discount_decimal,'taxTreatment',ql.tax_treatment,'rateProvenance',ql.rate_provenance,'category',ql.category,'region',ql.region) ORDER BY ql.ordinal) FILTER(WHERE ql.included),'[]') lines,coalesce(json_agg(json_build_object('description',ql.description,'reason',ql.exclusion_reason) ORDER BY ql.ordinal) FILTER(WHERE NOT ql.included),'[]') excluded FROM app.quote_revision qr JOIN app.quote_draft qd ON(qd.tenant_id,qd.current_revision_id)=(qr.tenant_id,qr.id) LEFT JOIN app.quote_line ql ON(ql.tenant_id,ql.quote_revision_id)=(qr.tenant_id,qr.id) WHERE qr.job_id=$1 AND qr.issuable=true GROUP BY qr.tenant_id,qr.id`,[jobId])).rows[0];
   if(!r)throw Object.assign(new Error("QUOTE_NOT_ISSUABLE"),{code:"QUOTE_NOT_ISSUABLE"});/* The same code as the coverage refusal (quote-repository). */if(expectedRevision!==undefined&&Number(r.revision)!==expectedRevision)throw new Error("QUOTE_CHANGED");/* #1132: preview only the saved revision the builder is looking at. *//* H1 QD-06: the copy this preview would reopen, found first. A cancelled send is never reopened. A sent copy still in play (V2) reopens as sent, so the draft checks below are only for a copy that will be made or remade. */const old=(await db.$client.query<any>(`SELECT id,content_hash,snapshot,(EXISTS(SELECT 1 FROM app.quote_send s WHERE s.job_id=$1 AND s.document_id=app.quote_document_version.id) AND coalesce((SELECT e.kind FROM app.acceptance_event e WHERE e.job_id=$1 AND e.document_id=app.quote_document_version.id ORDER BY e.recorded_at DESC,e.occurred_at DESC LIMIT 1) NOT IN('declined','superseded','acceptance_cancelled'),true)) issued,(EXISTS(SELECT 1 FROM app.quote_send s WHERE s.job_id=$1 AND s.document_id=app.quote_document_version.id) AND EXISTS(SELECT 1 FROM app.quote_document_version newer WHERE newer.job_id=$1 AND newer.document_version>app.quote_document_version.document_version)) passed_over FROM app.quote_document_version WHERE job_id=$1 AND quote_revision_id=$2 AND customer->>'email'=$3 AND parties_snapshot->>'bindingId'=$4 AND reference=$5 AND NOT EXISTS(SELECT 1 FROM app.quote_send s JOIN app.action_outbox o ON(o.tenant_id,o.id)=(s.tenant_id,s.outbox_action_id) WHERE s.job_id=$1 AND s.document_id=app.quote_document_version.id AND o.status='cancelled') ORDER BY document_version DESC LIMIT 1`,[jobId,r.id,recipient,parties.bindingId,reference])).rows[0];const reopen=Boolean(old&&old.issued===true&&old.passed_over!==true&&process.env.JOBGUARD_LOCAL_V2==="1");if(!reopen&&!evaluateDraftQuote({currency:r.currency,taxPolicyVersion:r.tax_policy_version,lines:r.lines as QuoteLine[],/* CW-11c: V2 accepts a whole no-VAT quote, as its save did. */allowNotVatRegistered:process.env.JOBGUARD_LOCAL_V2==="1"}).issuable)throw new Error("QUOTE_NOT_ISSUABLE");/* #1132 review: a draft saved under older rules (a 0 quantity) is checked again here. */
   await assertQuoteScopeCoverage(db,context.tenantId,jobId,r.id);
   /* CW-11c (V2 only): a quote priced without VAT says so on its document. If the job's VAT mode has changed since the quote was saved (the firm changed its answer), nothing is previewed or sent until it is saved again. */if(process.env.JOBGUARD_LOCAL_V2==="1")await assertV2QuoteVatAnswered(db.$client,jobId);const noVat=process.env.JOBGUARD_LOCAL_V2==="1"&&quoteNoVat(r.lines as QuoteLine[]);if(process.env.JOBGUARD_LOCAL_V2==="1"&&(await v2QuoteTaxTreatment(db.$client,jobId)===NOT_VAT_REGISTERED)!==noVat)throw Object.assign(new Error("QUOTE_VAT_MODE_CHANGED"),{code:"QUOTE_VAT_MODE_CHANGED"});
   const lines=(r.lines as QuoteLine[]).map(line=>({scopeItemId:line.scopeItemId,description:line.description,quantity:line.quantity,unit:line.unit,netPence:evaluateDraftQuote({currency:r.currency,taxPolicyVersion:r.tax_policy_version,lines:[line]}).totals.net.pence}));
   if(!reopen&&lines.reduce((total,line)=>total+line.netPence,0)!==Number(r.net_pence))throw new Error("QUOTE_LINE_TOTALS_MISMATCH");
   const issuer=await firmProfileIssuer(db,jobId);
   /* V2-DF-12: a V2 quote made from the builder's spoken notes (an on-device transcript) carries the plain line that the recording isn't kept. Typed notes, and main, don't. */
   const spoken=process.env.JOBGUARD_LOCAL_V2==="1"&&Boolean((await db.$client.query(`SELECT 1 FROM app.job_record_proposal p JOIN app.capture_source s ON (s.tenant_id,s.id,s.source_version)=(p.tenant_id,p.source_id,p.source_version) WHERE (p.tenant_id,p.job_id)=($1,$2) AND s.kind<>'text' LIMIT 1`,[context.tenantId,jobId])).rowCount);
     const exclusions=revisionExclusions(r.excluded);/* Third desktop review P2-7: worked out before reuse, so an unissued preview with other exclusions is never reused. */
   if(old&&(old.passed_over!==true||process.env.JOBGUARD_LOCAL_V2!=="1")){/* Desktop review P1-6, V2 only (pre-review P2-3: off V2 the sent copy stays the one accepted): a sent copy that a newer version has passed over (another recipient's preview) is one the V2 customer link no longer opens, so a fresh preview is made for approval. */const document=quoteDocumentV1.parse(old.snapshot),pdf=renderQuotePdf(document),hash=createHash("sha256").update(pdf).digest("hex");if(old.content_hash!==hash)throw new Error("QUOTE_CHANGED");if(old.issued===true&&process.env.JOBGUARD_LOCAL_V2==="1")return{documentId:old.id,document,hash,pdf};/* Fifth desktop review P1-5, V2 only (its customer link refuses a document once a newer version exists): a sent document still in play (not declined, superseded or its acceptance cancelled; pre-review P2-2) reopens as the copy the customer holds, even after the firm edits its details, so its customer link stays good. */assertNoRoomTotalPriceWording(document);if(JSON.stringify(document.issuer)===JSON.stringify(issuer)&&Boolean(document.noVat)===noVat&&document.lines.length===lines.length&&document.lines.every((line,index)=>line.netPence===lines[index]!.netPence)&&(old.issued===true||(JSON.stringify(document.exclusions)===JSON.stringify(exclusions)&&document.pdfLayout===QUOTE_PDF_LAYOUT&&Boolean(document.spokenNotes)===spoken)))/* Only an unissued preview is remade for its layout or exclusions; a sent one off V2 is still remade for a changed issuer or lines. */return{documentId:old.id,document,hash,pdf};}
   const sections=process.env.JOBGUARD_LOCAL_V2==="1"?(await readQuoteSections(db.$client,context.tenantId,[r.id])).get(r.id):undefined;/* V2-SQ-E: the revision's stored rooms, if any; immutable with the revision, so a reused preview already carries them. One line, so the integrity baselines' line numbers below stay put. */const maximum=Number((await db.$client.query(`SELECT coalesce(max(document_version),0) maximum FROM app.quote_document_version WHERE job_id=$1`,[jobId])).rows[0]?.maximum??0),documentVersion=Math.max(r.revision,maximum+1);
   const document=quoteDocumentV1.parse(attachCancellationKit({jobParties:parties,schemaVersion:"quote-document.v1",pdfLayout:QUOTE_PDF_LAYOUT,documentVersion,reference,quoteRevisionId:r.id,currency:"GBP",issuer,customer:{name:parties.customer.name,address:[...parties.site.addressLines,parties.site.town,parties.site.postcode],email:recipient},lines,exclusions,qualifications:["Synthetic fixture only; subject to clear site access"],...(spoken?{spokenNotes:true as const}:{}),...(noVat?{noVat:true as const}:{}),...(sections?{sections}:{}),subtotalPence:Number(r.subtotal_pence),discountPence:Number(r.discount_pence),netPence:Number(r.net_pence),taxPence:Number(r.tax_pence),totalPence:Number(r.total_pence)},process.env.JOBGUARD_ENV));
   assertNoRoomTotalPriceWording(document);/* #1132 review: a room shown as one total never states a line price in its wording. */const pdf=renderQuotePdf(document),hash=createHash("sha256").update(pdf).digest("hex");
   const id=randomUUID();await db.$client.query(`INSERT INTO app.quote_document_version(id,tenant_id,job_id,quote_revision_id,document_version,reference,content_hash,object_key,object_version_id,pdf_byte_length,issuer,customer,snapshot)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[id,context.tenantId,jobId,r.id,document.documentVersion,document.reference,hash,`runtime/quotes/${id}.pdf`,hash,pdf.byteLength,JSON.stringify(document.issuer),JSON.stringify(document.customer),JSON.stringify(document)]);return{documentId:id,document,hash,pdf};
  });
 }
 async issue(context:VerifiedTenantContext,jobId:string,input:{documentId:string;contentHash:string;recipient:string;commandId:string}){
  // A preview names the customer and site it froze. If the job's binding has since changed, that document is out of date: it cannot be sent and a new preview must be made and approved.
  const artifact=await withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT d.content_hash,d.document_version,d.snapshot,d.parties_snapshot->>'bindingId' AS binding_id,(SELECT x.binding_id::text FROM app.job_party_current x WHERE x.tenant_id=d.tenant_id AND x.job_id=d.job_id) AS current_binding_id FROM app.quote_document_version d WHERE d.id=$1 AND d.job_id=$2`,[input.documentId,jobId])).rows[0]);if(!artifact||!artifact.binding_id||artifact.binding_id!==artifact.current_binding_id)throw new Error("QUOTE_CHANGED");
  const authorizationId=randomUUID(),outboxActionId=randomUUID();const dispatcher=new UserCommandDispatcher(this.pool);
  const mutation=new IssueQuoteMutation({tenantId:context.tenantId,jobId,documentId:input.documentId,outboxActionId,recipients:[input.recipient],immutableContent:new TextDecoder().decode(renderQuotePdf(quoteDocumentV1.parse(artifact.snapshot)))});
  const expectedIssuer=quoteDocumentV1.parse(artifact.snapshot).issuer;
  let currentIssuer=expectedIssuer,superseded=false;
  await dispatcher.dispatch(context,{version:"command.v1",commandId:input.commandId,commandType:"quote.send",semanticKey:`quote-send:${input.documentId}`,actorMembershipId:DEMO_MEMBERSHIP_ID,subjectType:"quote_document",subjectRef:input.documentId,authorizationId,action:{actionType:"quote.send",recipient:JSON.stringify([input.recipient]),contentHash:input.contentHash,aggregateRevision:artifact.document_version,amountPence:null,currency:null,policyVersion:"free-quote-send.v1",expiresAt:new Date(Date.now()+3600_000)}},{
   lock:async(db,command)=>{
    await mutation.lock(db,command);
    // Check the immutable send under its existing replay lock, before receipt reuse.
    const prior=(await db.$client.query<{content_hash:string;recipients:string[]}>(`SELECT content_hash,recipients FROM app.quote_send WHERE job_id=$1 AND document_id=$2`,[jobId,input.documentId])).rows[0];
    if(prior&&(prior.content_hash!==input.contentHash||JSON.stringify(prior.recipients)!==JSON.stringify([input.recipient])))throw new Error("COMMAND_CONFLICT");
    if(artifact.content_hash!==input.contentHash||artifact.snapshot.customer.email!==input.recipient)throw new Error("QUOTE_CHANGED");
    /* CW-11c (V2 only): a first send whose VAT mode no longer matches the job's (the firm changed its answer since the preview) is refused; the builder saves the quote again. A send that already committed still replays. */if(!prior&&process.env.JOBGUARD_LOCAL_V2==="1")await assertV2QuoteVatAnswered(db.$client,jobId);if(!prior&&process.env.JOBGUARD_LOCAL_V2==="1"&&(await v2QuoteTaxTreatment(db.$client,jobId)===NOT_VAT_REGISTERED)!==Boolean(artifact.snapshot.noVat))throw Object.assign(new Error("QUOTE_VAT_MODE_CHANGED"),{code:"QUOTE_VAT_MODE_CHANGED"});
    if(!prior){/* #1132 review: an older preview with a 0 quantity is never first-sent; a send that already committed still replays. */assertNoRoomTotalPriceWording(quoteDocumentV1.parse(artifact.snapshot));/* Fourth desktop review P2-6: nor, on V2, one whose frozen exclusions differ from its revision's. */if(process.env.JOBGUARD_LOCAL_V2==="1"&&JSON.stringify(quoteDocumentV1.parse(artifact.snapshot).exclusions)!==JSON.stringify(revisionExclusions((await db.$client.query<{excluded:Array<{description:string;reason:string|null}>}>(`SELECT coalesce(json_agg(json_build_object('description',description,'reason',exclusion_reason) ORDER BY ordinal),'[]') excluded FROM app.quote_line WHERE tenant_id=$1 AND quote_revision_id=$2 AND NOT included`,[context.tenantId,artifact.snapshot.quoteRevisionId])).rows[0]!.excluded)))throw new Error("QUOTE_CHANGED");if(quoteDocumentV1.parse(artifact.snapshot).lines.some(line=>/^0(?:\.0+)?$/.test(line.quantity)))throw new Error("QUOTE_NOT_ISSUABLE");/* #1132 review: a first send must be of the draft's current revision; a tab holding an older preview is refused. A committed send still replays. */const head=(await db.$client.query<{current_revision_id:string|null}>(`SELECT current_revision_id FROM app.quote_draft WHERE tenant_id=$1 AND job_id=$2 FOR SHARE`,[context.tenantId,jobId])).rows[0];superseded=!head||head.current_revision_id!==artifact.snapshot.quoteRevisionId;currentIssuer=await firmProfileIssuer(db,jobId,expectedIssuer);}
   },
   mutate:async(db,command)=>{
    const result=await mutation.mutate(db,command);
    // Preserve existing refusals first; a changed issuer rolls back every provisional send effect.
    if(JSON.stringify(expectedIssuer)!==JSON.stringify(currentIssuer)||superseded)throw new Error("QUOTE_CHANGED");/* #1132: an older tab's superseded revision rolls back here too, after the existing scope refusals. */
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
