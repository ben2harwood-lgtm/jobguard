import { beginRepositoryCommand, completeRepositoryCommand } from "./repository-command.js";
import { rethrowJobWorkState, checkPostLockSourceLifecycle } from "./job-work-state-sources.js";
import { FinalAccountLockError } from "@jobguard/core";
import { createHash } from "node:crypto";
import { z } from "zod";
import { confirmedVariationPriceV1, priceVariation, instantV1, browserLocalDictationAcquisitionV1 } from "@jobguard/core";
import{randomUUID}from"node:crypto";import{appendAuditBatch}from"./audit.js";import{withTenant,type TenantTransaction,type VerifiedTenantContext}from"./tenant-context.js";import type{Pool}from"pg";import{variationProposalV1,type VariationApproval,type VariationRevision}from"@jobguard/core";
/** Typed stale-commercial-revision refusal shared by HTTP and persistence. */
export class VariationRevisionConflict extends Error {
 constructor(readonly code: string = "VARIATION_REVISION_CONFLICT") { super(code); this.name = "VariationRevisionConflict"; }
}
/** Q144 DF-13: the words said on the device for an extra, as the quote's on-device dictation records them. */
export const spokenExtraSourceV1=z.object({text:z.string().min(1).max(50_000),acquisition:browserLocalDictationAcquisitionV1.extend({}).strict()}).strict();
export type SpokenExtraSource=z.infer<typeof spokenExtraSourceV1>;
export async function insertVariationProposal(db:TenantTransaction,tenantId:string,raw:unknown){const p=variationProposalV1.parse(raw);if(!p.existingScopeItemId){await db.$client.query(`INSERT INTO app.scope_identity(id,tenant_id,job_id,state)VALUES($1,$2,$3,'reserved') ON CONFLICT DO NOTHING`,[p.scopeItemId,tenantId,p.jobId]);if(p.lineageParentScopeItemId)await db.$client.query(`INSERT INTO app.scope_lineage(tenant_id,job_id,parent_scope_item_id,child_scope_item_id,kind)VALUES($1,$2,$3,$4,'variation') ON CONFLICT DO NOTHING`,[tenantId,p.jobId,p.lineageParentScopeItemId,p.scopeItemId]);}const s=p.suggestion;await db.$client.query(`INSERT INTO app.variation(id,tenant_id,job_id,scope_item_id,existing_scope_item_id,lineage_parent_scope_item_id,capture_kind,capture_text,description,ai_rate_pence,ai_source_ref,ai_source_hash,ai_rate_version)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[p.id,tenantId,p.jobId,p.scopeItemId,p.existingScopeItemId,p.lineageParentScopeItemId,p.captureKind,p.captureText,p.description,s?.unitRatePence??null,s?.sourceRef??null,s?.sourceHash??null,s?.rateVersion??null]);return p;}
/** Whether Final Check found this extra. An extra's origin is written with it and never changes. */
export async function foundByFinalCheck(db:TenantTransaction,tenantId:string,variationId:string):Promise<boolean>{return Boolean((await db.$client.query(`SELECT 1 FROM app.extra_origin WHERE tenant_id=$1 AND variation_id=$2 AND kind='jobguard_catch'`,[tenantId,variationId])).rowCount);}
/** Writes the priced revision rows. Returns false for an exact replay of an already committed revision (no second effect).
 * The replay look-up rides in the variation row-lock statement (sequential replay; a stale writer costs one query). If it finds
 * nothing but the locked row already shows this command's own write (an identical concurrent twin that waited on the lock, whose
 * statement snapshot predates the winner's commit), a separate fresh-snapshot look-up recovers the replay. */
async function writePricedRevision(db:TenantTransaction,tenantId:string,r:VariationRevision,enforceLive:boolean):Promise<boolean>{
 const current=await db.$client.query(`SELECT state,current_revision_id,(SELECT j.status<>'live' FROM app.job j WHERE j.tenant_id=$1 AND j.id=variation.job_id) job_closed,(SELECT jsonb_build_object('variation_id',x.variation_id,'revision',x.revision,'previous',x.previous_revision_id,'description',x.description,'unit',x.unit,'rate',x.unit_rate_pence::text,'delta',x.signed_delta_pence::text,'hash',x.content_hash) FROM app.variation_revision x WHERE x.tenant_id=$1 AND x.id=$3) prior FROM app.variation WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[tenantId,r.variationId,r.id]);
 const row=current.rows[0];
 if(!current.rowCount||!row)throw new Error("VARIATION_NOT_FOUND");
 let prior=row.prior as Record<string,unknown>|null|undefined;
 if(!prior&&row.current_revision_id===r.id)prior=(await db.$client.query(`SELECT jsonb_build_object('variation_id',x.variation_id,'revision',x.revision,'previous',x.previous_revision_id,'description',x.description,'unit',x.unit,'rate',x.unit_rate_pence::text,'delta',x.signed_delta_pence::text,'hash',x.content_hash) prior FROM app.variation_revision x WHERE x.tenant_id=$1 AND x.id=$2`,[tenantId,r.id])).rows[0]?.prior;
 if(prior){
  const same=prior.variation_id===r.variationId&&(prior.previous??null)===(r.previousRevisionId??null)&&prior.revision===r.revision&&prior.description===r.description&&prior.unit===r.unit&&prior.rate===String(r.unitRatePence)&&prior.delta===String(r.signedDeltaPence)&&prior.hash===r.contentHash;
  if(!same)throw new VariationRevisionConflict("VARIATION_COMMAND_CONFLICT");
  return false;
 }
 if(enforceLive&&row.job_closed===true)throw new Error("ACTIVATION_REQUIRED");
 if(row.current_revision_id!==r.previousRevisionId)throw new VariationRevisionConflict();
 try { await db.$client.query(`INSERT INTO app.variation_revision(id,tenant_id,job_id,variation_id,scope_item_id,revision,previous_revision_id,description,quantity_decimal,unit,unit_rate_pence,signed_delta_pence,content_hash,confirmed_by_membership_id,rate_provenance_kind,rate_source_ref,rate_source_hash,rate_version)SELECT $1,$2,job_id,id,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16 FROM app.variation WHERE tenant_id=$2 AND id=$17`,[r.id,tenantId,r.scopeItemId,r.revision,r.previousRevisionId,r.description,r.quantity,r.unit,r.unitRatePence,r.signedDeltaPence,r.contentHash,r.confirmedByMembershipId,r.rateProvenance.kind,r.rateProvenance.sourceRef,r.rateProvenance.sourceHash,r.rateProvenance.rateVersion,r.variationId]); } catch(error:unknown) {
  if((error as {code?:string})?.code==="23514" && error instanceof Error && error.message==="CATCH_PRICE_LOCKED")throw new VariationRevisionConflict("CATCH_PRICE_LOCKED");
  throw error;
 }
 await db.$client.query(`INSERT INTO app.variation_rate_observation(id,tenant_id,job_id,variation_id,revision_id,unit,unit_rate_pence,provenance_kind,source_ref,source_hash,rate_version)SELECT $1,$2,job_id,id,$3,$4,$5,$6,$7,$8,$9 FROM app.variation WHERE tenant_id=$2 AND id=$10`,[randomUUID(),tenantId,r.id,r.unit,r.unitRatePence,r.rateProvenance.kind,r.rateProvenance.sourceRef,r.rateProvenance.sourceHash,r.rateProvenance.rateVersion,r.variationId]);
 await db.$client.query(`UPDATE app.variation SET state='priced',current_revision_id=$1 WHERE tenant_id=$2 AND id=$3`,[r.id,tenantId,r.variationId]);
 return true;
}
/** Only the named database refusal becomes a commercial conflict. */
function rethrowVariationLock(error: unknown): never {
 if(error instanceof Error && error.message === "VARIATION_LOCKED_BY_FINAL_ACCOUNT")
  throw new VariationRevisionConflict("VARIATION_LOCKED_BY_FINAL_ACCOUNT");
 // V2 (2116): an extra a customer choice withdrew can't be re-priced, and a job Close or final-account lock in flight is a retryable conflict.
 if(error instanceof Error && error.message === "VARIATION_WITHDRAWN_BY_CHOICE")
  throw new VariationRevisionConflict("VARIATION_WITHDRAWN_BY_CHOICE");
 if(error instanceof Error && error.message === "VARIATION_JOB_BUSY")throw new VariationRevisionConflict();
 throw error;
}
/** Pricing a variation appends exactly one audit event in the same transaction; an exact replay appends none.
 * Capture commands price through writePricedRevision and keep their own single capture event. */
export async function insertPricedVariation(db:TenantTransaction,tenantId:string,r:VariationRevision){
 try {
 if(await writePricedRevision(db,tenantId,r,true))await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${r.confirmedByMembershipId}`,eventType:"variation.priced",subjectType:"variation",subjectRef:r.variationId,payload:{references:{revisionId:r.id,revision:String(r.revision)},hashes:{contentHash:r.contentHash},classifications:{action:"commercial"}}}]);
 return r;
 } catch(error) { rethrowVariationLock(error); }
}
async function storedApproval(db:TenantTransaction,tenantId:string,revisionId:string):Promise<VariationApproval>{
 const stored=(await db.$client.query(`SELECT id,revision_id,revision,content_hash,signed_delta_pence::text signed_delta_pence,method,actor_membership_id,evidence_id,approved_at FROM app.variation_approval WHERE tenant_id=$1 AND revision_id=$2`,[tenantId,revisionId])).rows[0];
 if(!stored)throw new Error("EXACT_CURRENT_PRICED_REVISION_REQUIRED");
 return{id:stored.id,revisionId:stored.revision_id,revision:stored.revision,contentHash:stored.content_hash,signedDeltaPence:Number(stored.signed_delta_pence),method:stored.method,actorMembershipId:stored.actor_membership_id,evidenceId:stored.evidence_id??null,approvedAt:stored.approved_at};
}
/** Approval is idempotent on its own id: an exact committed replay returns the stored approval before any stale-write check,
 * a reused id with a different payload is a typed conflict, and every returned field is read back from the stored row. */
export async function approvePricedVariation(db:TenantTransaction,tenantId:string,variationId:string,a:VariationApproval){
 try {
 const v=await db.$client.query(`SELECT job_id,current_revision_id,state,(SELECT j.status<>'live' FROM app.job j WHERE j.tenant_id=$1 AND j.id=variation.job_id) job_closed,(SELECT jsonb_build_object('variation_id',x.variation_id,'revision_id',x.revision_id,'revision',x.revision,'hash',x.content_hash,'delta',x.signed_delta_pence::text,'method',x.method,'actor',x.actor_membership_id,'evidence',x.evidence_id) FROM app.variation_approval x WHERE x.tenant_id=$1 AND x.id=$3) prior FROM app.variation WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[tenantId,variationId,a.id]);
 const row=v.rows[0];
 let prior=row?.prior as Record<string,unknown>|null|undefined;
 if(row&&!prior&&row.state==="approved"&&row.current_revision_id===a.revisionId)prior=(await db.$client.query(`SELECT jsonb_build_object('variation_id',x.variation_id,'revision_id',x.revision_id,'revision',x.revision,'hash',x.content_hash,'delta',x.signed_delta_pence::text,'method',x.method,'actor',x.actor_membership_id,'evidence',x.evidence_id) prior FROM app.variation_approval x WHERE x.tenant_id=$1 AND x.id=$2`,[tenantId,a.id])).rows[0]?.prior;
 if(prior){
  const same=prior.variation_id===variationId&&prior.revision_id===a.revisionId&&prior.revision===a.revision&&prior.hash===a.contentHash&&prior.delta===String(a.signedDeltaPence)&&prior.method===a.method&&prior.actor===a.actorMembershipId&&(prior.evidence??null)===(a.evidenceId??null);
  if(!same)throw new VariationRevisionConflict("VARIATION_COMMAND_CONFLICT");
  return storedApproval(db,tenantId,a.revisionId);
 }
 if(!row||row.state!=="priced"&&row.state!=="approved"||row.current_revision_id!==a.revisionId)throw new Error("EXACT_CURRENT_PRICED_REVISION_REQUIRED");
 if(row.job_closed===true)throw new Error("ACTIVATION_REQUIRED");
 const exact=await db.$client.query(`SELECT 1 FROM app.variation_revision WHERE tenant_id=$1 AND id=$2 AND revision=$3 AND content_hash=$4 AND signed_delta_pence=$5`,[tenantId,a.revisionId,a.revision,a.contentHash,a.signedDeltaPence]);
 if(!exact.rowCount)throw new Error("EXACT_CURRENT_PRICED_REVISION_REQUIRED");
 // Customer approval binds finalized original evidence for this exact tenant and job.
 if(a.method==="customer_evidence"){
  const evidence=await db.$client.query(`SELECT e.id FROM app.evidence_object e WHERE e.tenant_id=$1 AND e.job_id=$2 AND e.id=$3 AND e.kind='original' AND e.server_verified_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.evidence_invalidation i WHERE i.tenant_id=e.tenant_id AND i.evidence_id=e.id)`,[tenantId,row.job_id,a.evidenceId]);
  if(!evidence.rowCount)throw new Error("CUSTOMER_EVIDENCE_REQUIRED");
 }
 // One statement: the approval and, for newly approved scope only, its single operational progress identity.
 // Existing scope already has one; a pending or rejected proposal never reaches this statement.
 const inserted=await db.$client.query(`WITH ins AS (INSERT INTO app.variation_approval(id,tenant_id,job_id,variation_id,revision_id,revision,content_hash,signed_delta_pence,method,actor_membership_id,evidence_id,approved_at)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(tenant_id,revision_id) DO NOTHING RETURNING id,variation_id), prog AS (INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id) SELECT v.tenant_id,v.job_id,v.scope_item_id FROM app.variation v JOIN ins ON ins.variation_id=v.id WHERE v.tenant_id=$2 AND v.existing_scope_item_id IS NULL ON CONFLICT DO NOTHING) SELECT id FROM ins`,[a.id,tenantId,row.job_id,variationId,a.revisionId,a.revision,a.contentHash,a.signedDeltaPence,a.method,a.actorMembershipId,a.evidenceId,a.approvedAt]);
 if(inserted.rowCount){
  await db.$client.query(`UPDATE app.variation SET state='approved' WHERE tenant_id=$1 AND id=$2`,[tenantId,variationId]);
  await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${a.actorMembershipId}`,eventType:"variation.approved",subjectType:"variation",subjectRef:variationId,payload:{references:{revisionId:a.revisionId,method:a.method},hashes:{contentHash:a.contentHash},classifications:{action:"commercial"}}}]);
 }
 return storedApproval(db,tenantId,a.revisionId);
 } catch(error) { rethrowVariationLock(error); }
}

export type VariationWorkspaceRow={id:string;scopeItemId:string;existingScopeItemId:string|null;lineageParentScopeItemId:string|null;description:string;captureText:string;saidText?:string;state:string;currentRevisionId:string|null;revisions:Array<{id:string;revision:number;description:string;quantity:string;unit:string;unitRatePence:number;signedDeltaPence:number;contentHash:string;approved:boolean;approvalMethod:string|null;rejected:boolean;actor:string;source:string}>};
const builderCaptureV1 = z.object({
 version: z.literal("log-builder-extra.v1"), proposal: z.unknown(), actorMembershipId: z.guid({ error: "Invalid uuid" }),
 price: z.unknown(), deviceId: z.string().min(1).max(200).nullable(), deviceCapturedAt: z.string().nullable(),
}).strict();
const withdrawalV1 = z.object({
 version: z.literal("variation-withdrawal.v1"), id: z.guid({ error: "Invalid uuid" }), jobId: z.guid({ error: "Invalid uuid" }), variationId: z.guid({ error: "Invalid uuid" }),
 actorMembershipId: z.guid({ error: "Invalid uuid" }), reasonCode: z.enum(["not_completed", "duplicate_capture", "entered_in_error", "builder_withdrawn"]),
}).strict();
export class BuilderCaptureError extends Error {
 constructor(readonly code: "INVALID_BUILDER_CAPTURE" | "FORBIDDEN" | "COMMAND_CONFLICT") { super(code); }
}
function captureCommandFailure(error: unknown): never {
 // Existing controlled final-review routines expose their PostgreSQL refusal.
 // Do not turn those into a different application-level code.
 if((error as {code?:string})?.code==="42501")throw error;
 if(error instanceof Error && ["COMMAND_CONFLICT","FORBIDDEN"].includes(error.message))throw new BuilderCaptureError(error.message as "COMMAND_CONFLICT"|"FORBIDDEN");
 throw error;
}
const captureCanonical = (value: unknown): string => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value)
 ? `[${value.map(captureCanonical).join(",")}]`
 : `{${Object.entries(value as Record<string, unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([key,child])=>`${JSON.stringify(key)}:${captureCanonical(child)}`).join(",")}}`;
export class VariationRepository{
 constructor(private readonly pool:Pool){}

 /** AddFinalReviewExtra keeps SH-1 identity/pricing/origin and serializes against the immutable lock. */
 async addFinalReviewExtra(context: VerifiedTenantContext, raw: unknown): Promise<{variationId:string}> {
  const checked=finalReviewCaptureV1.safeParse(raw);
  if(!checked.success)throw new BuilderCaptureError("INVALID_BUILDER_CAPTURE");
  const p=variationProposalV1.parse(checked.data.proposal),price=confirmedVariationPriceV1.nullable().parse(checked.data.price),c=checked.data;
  if(!instantV1.nullable().safeParse(c.deviceCapturedAt).success || (price && price.confirmedByMembershipId!==c.actorMembershipId))throw new BuilderCaptureError("INVALID_BUILDER_CAPTURE");
  const legacyJson=captureCanonical({...c,proposal:p,price});
  return withTenant(this.pool,context,async db=>{
   const member=(await db.$client.query<{role:string}>(`SELECT role FROM app.membership WHERE tenant_id=$1 AND id=$2 AND role='owner' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,[context.tenantId,c.actorMembershipId])).rows[0];
   if(!member)throw new BuilderCaptureError("FORBIDDEN");
   const begin=()=>beginRepositoryCommand<{variationId:string}>(db,{tenantId:context.tenantId,actorMembershipId:c.actorMembershipId,
    commandId:p.id,commandType:"AddFinalReviewExtra",semanticKey:`extra-origin:${p.jobId}:${p.id}`,jobId:p.jobId,legacyJson});
   // A replay precedes final-review state checks, as before. No claim is made in
   // a separate transaction: absent receipts still follow the original lock order.
   if((await db.$client.query("SELECT 1 FROM app.command_receipt WHERE tenant_id=$1 AND command_id=$2",[context.tenantId,p.id])).rowCount){
    const prior=await begin();if(prior.kind==="replay")return prior.result;
   }
   await db.$client.query(`SELECT app.prepare_final_review_extra($1,$2,$3)`,[context.tenantId,p.jobId,c.actorMembershipId]);
   const claimed=await begin();if(claimed.kind==="replay")return claimed.result;
   // Same proposal writer, with a server-selected origin; no human/AI origin is trusted.
   if(!p.existingScopeItemId){await db.$client.query(`INSERT INTO app.scope_identity(id,tenant_id,job_id,state)VALUES($1,$2,$3,'reserved') ON CONFLICT DO NOTHING`,[p.scopeItemId,context.tenantId,p.jobId]);if(p.lineageParentScopeItemId)await db.$client.query(`INSERT INTO app.scope_lineage(tenant_id,job_id,parent_scope_item_id,child_scope_item_id,kind)VALUES($1,$2,$3,$4,'variation') ON CONFLICT DO NOTHING`,[context.tenantId,p.jobId,p.lineageParentScopeItemId,p.scopeItemId]);}
   await db.$client.query(`INSERT INTO app.variation(id,tenant_id,job_id,scope_item_id,existing_scope_item_id,lineage_parent_scope_item_id,capture_kind,capture_text,description,origin)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'final_review')`,[p.id,context.tenantId,p.jobId,p.scopeItemId,p.existingScopeItemId,p.lineageParentScopeItemId,p.captureKind,p.captureText,p.description]);
   await db.$client.query(`INSERT INTO app.extra_origin(tenant_id,job_id,variation_id,job_track,kind,command_id,raising_membership_id,raising_role,device_id,device_captured_at,provenance) VALUES($1,$2,$3,'small_builder','final_review',$3,$4,'owner',$5,$6,'command')`,[context.tenantId,p.jobId,p.id,c.actorMembershipId,c.deviceId,c.deviceCapturedAt]);
   if(price)await writePricedRevision(db,context.tenantId,priceVariation({id:randomUUID(),variationId:p.id,previous:null,proposal:p,description:p.description,contentHash:createHash("sha256").update(captureCanonical({description:p.description,price})).digest("hex"),confirmed:price}),false);

   await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${c.actorMembershipId}`,eventType:"variation.final_review_added",subjectType:"variation",subjectRef:p.id,payload:{references:{jobId:p.jobId,commandId:p.id,origin:"final_review"},hashes:{capture:createHash("sha256").update(p.captureText).digest("hex")}}}]);
   return completeRepositoryCommand<{variationId:string}>(db,p.id);
  }).catch(rethrowJobWorkState).catch(captureCommandFailure).catch((error:unknown)=>{if(error instanceof Error && error.message==="FINAL_REVIEW_CLOSED")throw new FinalAccountLockError("FINAL_REVIEW_CLOSED");throw error;});
 }

 /** Non-commercial capture: same receipt/origin contract as SH-1, without send or fee authority. */
 /** Q144 DF-13: `spoken` (V2 only, 2247) keeps the words said for the extra as an ordinary on-device capture source,
  * linked to the extra; the extra itself stays a typed capture of its description. */
 async logBuilderExtra(context: VerifiedTenantContext, raw: unknown, spoken?: SpokenExtraSource): Promise<{variationId:string}> {
  const parsed=builderCaptureV1.safeParse(raw);
  if(!parsed.success)throw new BuilderCaptureError("INVALID_BUILDER_CAPTURE");
  const proposalResult=variationProposalV1.safeParse(parsed.data.proposal);
  const priceResult=confirmedVariationPriceV1.nullable().safeParse(parsed.data.price);
  if(!proposalResult.success || !priceResult.success || !instantV1.nullable().safeParse(parsed.data.deviceCapturedAt).success)throw new BuilderCaptureError("INVALID_BUILDER_CAPTURE");
  const input={...parsed.data,proposal:proposalResult.data,price:priceResult.data},p=input.proposal;
  if(input.price && input.price.confirmedByMembershipId!==input.actorMembershipId)throw new BuilderCaptureError("FORBIDDEN");
  const said=spoken===undefined?null:spokenExtraSourceV1.parse(spoken),saidBytes=said?Buffer.from(said.text,"utf8"):null;
  const saidHash=saidBytes?createHash("sha256").update(saidBytes).digest("hex"):null;
  // A spoken extra's replay key includes its words' hash, so a retry with other words is a conflict, never a quiet replay.
  const legacyJson=captureCanonical(said?{...input,spoken:{sha256:saidHash,acquisition:said.acquisition}}:input);
  return withTenant(this.pool,context,async db=>{
   const membershipSql=`SELECT role FROM app.membership WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`;
   let member=(await db.$client.query<{role:string}>(membershipSql,[context.tenantId,input.actorMembershipId])).rows[0];
   if(!member || member.role!=="owner")throw new BuilderCaptureError("FORBIDDEN");
   // Final locking uses this same command gate before its job lock. A shared ID
   // cannot claim a receipt while its rival holds the job and waits for it.
   await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`final-review-command:${context.tenantId.toLowerCase()}:${p.id.toLowerCase()}`]);
   member=(await db.$client.query<{role:string}>(membershipSql,[context.tenantId,input.actorMembershipId])).rows[0];
   if(!member || member.role!=="owner")throw new BuilderCaptureError("FORBIDDEN");
   const claimed=await beginRepositoryCommand<{variationId:string}>(db,{tenantId:context.tenantId,actorMembershipId:input.actorMembershipId,
    commandId:p.id,commandType:"LogBuilderExtra",semanticKey:`extra-origin:${p.jobId}:${p.id}`,jobId:p.jobId,legacyJson});
   if(claimed.kind==="replay")return claimed.result;
   // No direct row lock on app.job: PostgreSQL demands UPDATE privilege for every FOR [NO KEY] UPDATE/SHARE
   // strength and jobguard_runtime has none on app.job. Exactly-once comes from the receipt claim above
   // (its unique key makes a concurrent twin wait for this transaction) and the variation/origin keys.
   // The existing source trigger takes the job SHARE lock before site capture
   // joins capacity 184 and source 144. Never hold capacity while waiting for job.
   // The variation insert's foreign keys take KEY SHARE locks on this job's track and scope rows.
   // Every synthetic practice environment is accepted (the track column admits only these two);
   // any other value, such as a production one, is refused by default.
   await checkPostLockSourceLifecycle(db,p.jobId,input.actorMembershipId);
   const job=await db.$client.query(`SELECT j.id FROM app.job j JOIN app.job_commercial_track t ON(t.tenant_id,t.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.id=$2 AND j.status='live' AND t.job_track='small_builder' AND t.environment IN ('synthetic_demo','pilot_no_charge')`,[context.tenantId,p.jobId]);
   if(!job.rowCount)throw new BuilderCaptureError("FORBIDDEN");
   await insertVariationProposal(db,context.tenantId,p);
   await db.$client.query(`INSERT INTO app.extra_origin(tenant_id,job_id,variation_id,job_track,kind,command_id,raising_membership_id,raising_role,device_id,device_captured_at,provenance)
    VALUES($1,$2,$3,'small_builder','builder_logged',$3,$4,$5,$6,$7,'command')`,[context.tenantId,p.jobId,p.id,input.actorMembershipId,member.role,input.deviceId,input.deviceCapturedAt]);
   if(said){
    const sourceId=randomUUID();
    await db.$client.query(`INSERT INTO app.capture_source(id,tenant_id,kind,content_bytes,content_text,sha256,acquisition_metadata,audio_byte_length) VALUES($1,$2,'browser_local_transcript',$3,$4,$5,$6,0)`,[sourceId,context.tenantId,saidBytes,said.text,saidHash,said.acquisition]);
    await db.$client.query(`INSERT INTO app.v2_variation_capture(tenant_id,job_id,variation_id,source_id) VALUES($1,$2,$3,$4)`,[context.tenantId,p.jobId,p.id,sourceId]);
   }
   if(input.price){
    const revision=priceVariation({id:randomUUID(),variationId:p.id,previous:null,proposal:p,description:p.description,
     contentHash:createHash("sha256").update(captureCanonical({description:p.description,price:input.price})).digest("hex"),confirmed:input.price});
    await writePricedRevision(db,context.tenantId,revision,false);
   }
   await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"variation.builder_logged",subjectType:"variation",subjectRef:p.id,payload:{references:{jobId:p.jobId,commandId:p.id,origin:"builder_logged"},hashes:{capture:createHash("sha256").update(p.captureText).digest("hex")}}}]);
   return completeRepositoryCommand<{variationId:string}>(db,p.id);
  }).catch(rethrowJobWorkState).catch(captureCommandFailure);
 }
 /** Persistence seam only; SV-2 adds no Withdraw command, route or screen. */
 async recordWithdrawal(context: VerifiedTenantContext, raw: unknown): Promise<void> {
  const parsed=withdrawalV1.safeParse(raw);
  if(!parsed.success)throw new BuilderCaptureError("INVALID_BUILDER_CAPTURE");
  const input=parsed.data;
  await withTenant(this.pool,context,async db=>{
   const member=await db.$client.query(`SELECT 1 FROM app.membership WHERE tenant_id=$1 AND id=$2 AND role='owner' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,[context.tenantId,input.actorMembershipId]);
   if(!member.rowCount)throw new BuilderCaptureError("FORBIDDEN");
   const row=await db.$client.query("SELECT id FROM app.variation WHERE tenant_id=$1 AND job_id=$2 AND id=$3 FOR UPDATE",[context.tenantId,input.jobId,input.variationId]);
   if(!row.rowCount)throw new BuilderCaptureError("FORBIDDEN");
   await db.$client.query(`INSERT INTO app.variation_withdrawal(tenant_id,job_id,id,variation_id,actor_membership_id,reason_code) VALUES($1,$2,$3,$4,$5,$6)`,[context.tenantId,input.jobId,input.id,input.variationId,input.actorMembershipId,input.reasonCode]);
   await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"variation.withdrawal_recorded",subjectType:"variation",subjectRef:input.variationId,payload:{references:{withdrawalId:input.id,jobId:input.jobId}}}]);
  }).catch(rethrowJobWorkState);
 }
 /** Q144 DF-13 (V2 database only, 2247): the words said for each of the job's extras, through their firm-locked links.
  * Erased words (DF-12) come back empty and are left out. */
 async readSpokenSources(context:VerifiedTenantContext,jobId:string):Promise<Map<string,string>>{return withTenant(this.pool,context,async db=>{
  const rows=(await db.$client.query<{variation_id:string;content_text:string}>(`SELECT c.variation_id,s.content_text FROM app.v2_variation_capture c JOIN app.capture_source s ON(s.tenant_id,s.id)=(c.tenant_id,c.source_id) WHERE c.tenant_id=$1 AND c.job_id=$2`,[context.tenantId,jobId])).rows;
  return new Map(rows.filter(row=>row.content_text!=="").map(row=>[row.variation_id,row.content_text]));
 })}
 async read(context:VerifiedTenantContext,jobId:string){return withTenant(this.pool,context,async db=>{const activation=await db.$client.query(`SELECT accepted_net_value_pence AS accepted_net_pence,recovery_cap_pence FROM app.job WHERE tenant_id=$1 AND id=$2 AND status IN('live','invoiced','paid')`,[context.tenantId,jobId]);if(!activation.rowCount)throw new Error("ACTIVATION_REQUIRED");const scope=await db.$client.query(`SELECT id FROM app.scope_identity WHERE tenant_id=$1 AND job_id=$2 AND state='confirmed' ORDER BY id LIMIT 1`,[context.tenantId,jobId]);if(!scope.rowCount)throw new Error("SCOPE_REQUIRED");const values=await db.$client.query(`SELECT v.id,v.scope_item_id,v.existing_scope_item_id,v.lineage_parent_scope_item_id,v.description,v.capture_text,v.state,v.current_revision_id,r.id revision_id,r.revision,r.description revision_description,r.quantity_decimal,r.unit,r.unit_rate_pence,r.signed_delta_pence,r.content_hash,r.confirmed_by_membership_id,r.rate_source_ref,(a.id IS NOT NULL) approved,a.method approval_method,(x.id IS NOT NULL) rejected FROM app.variation v LEFT JOIN app.variation_revision r ON r.tenant_id=v.tenant_id AND r.variation_id=v.id LEFT JOIN app.variation_approval a ON a.tenant_id=r.tenant_id AND a.revision_id=r.id LEFT JOIN app.variation_rejection x ON x.tenant_id=r.tenant_id AND x.revision_id=r.id WHERE v.tenant_id=$1 AND v.job_id=$2 ORDER BY v.created_at,r.revision`,[context.tenantId,jobId]);const map=new Map<string,VariationWorkspaceRow>();for(const row of values.rows){let item=map.get(row.id);if(!item){item={id:row.id,scopeItemId:row.scope_item_id,existingScopeItemId:row.existing_scope_item_id,lineageParentScopeItemId:row.lineage_parent_scope_item_id,description:row.description,captureText:row.capture_text,state:row.state,currentRevisionId:row.current_revision_id,revisions:[]};map.set(row.id,item)}if(row.revision_id)item.revisions.push({id:row.revision_id,revision:row.revision,description:row.revision_description,quantity:row.quantity_decimal,unit:row.unit,unitRatePence:Number(row.unit_rate_pence),signedDeltaPence:Number(row.signed_delta_pence),contentHash:row.content_hash,approved:row.approved,approvalMethod:row.approval_method??null,rejected:row.rejected,actor:`membership:${row.confirmed_by_membership_id}`,source:row.rate_source_ref});}return{baselinePence:Number(activation.rows[0].accepted_net_pence),capPence:Number(activation.rows[0].recovery_cap_pence),parentScopeItemId:scope.rows[0].id,variations:[...map.values()]};}).catch(rethrowJobWorkState)}
 async transact<T>(context:VerifiedTenantContext,fn:(db:TenantTransaction)=>Promise<T>){return withTenant(this.pool,context,fn).catch(rethrowJobWorkState)}
 async reject(db:TenantTransaction,tenantId:string,input:{id:string;variationId:string;revisionId:string;actorMembershipId:string}){
  try { return await this.rejectLocked(db,tenantId,input); } catch(error) { rethrowVariationLock(error); }
 }
 private async rejectLocked(db:TenantTransaction,tenantId:string,input:{id:string;variationId:string;revisionId:string;actorMembershipId:string}){
  const row=await db.$client.query(`SELECT job_id,state,current_revision_id,(SELECT j.status<>'live' FROM app.job j WHERE j.tenant_id=$1 AND j.id=variation.job_id) job_closed,(SELECT jsonb_build_object('variation_id',x.variation_id,'revision_id',x.revision_id,'actor',x.actor_membership_id) FROM app.variation_rejection x WHERE x.tenant_id=$1 AND x.id=$3) prior FROM app.variation WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[tenantId,input.variationId,input.id]);
  if(!row.rowCount)throw new Error("VARIATION_NOT_FOUND");
  const variation=row.rows[0];let prior=variation.prior as Record<string,unknown>|null|undefined;
  if(!prior&&variation.state==="rejected"&&variation.current_revision_id===input.revisionId)prior=(await db.$client.query(`SELECT jsonb_build_object('variation_id',x.variation_id,'revision_id',x.revision_id,'actor',x.actor_membership_id) prior FROM app.variation_rejection x WHERE x.tenant_id=$1 AND x.id=$2`,[tenantId,input.id])).rows[0]?.prior;
  if(prior){
   if(prior.variation_id!==input.variationId||prior.revision_id!==input.revisionId||prior.actor!==input.actorMembershipId)throw new VariationRevisionConflict("VARIATION_COMMAND_CONFLICT");
   return input;
  }
  if(variation.state!=="priced"||variation.current_revision_id!==input.revisionId)throw new VariationRevisionConflict();
  if(variation.job_closed===true)throw new Error("ACTIVATION_REQUIRED");
  const approved=await db.$client.query(`SELECT 1 FROM app.variation_approval WHERE tenant_id=$1 AND revision_id=$2`,[tenantId,input.revisionId]);
  if(approved.rowCount)throw new VariationRevisionConflict();
  const inserted=await db.$client.query(`INSERT INTO app.variation_rejection(id,tenant_id,job_id,variation_id,revision_id,actor_membership_id,reason_code,rejected_at)VALUES($1,$2,$3,$4,$5,$6,'customer_did_not_approve',transaction_timestamp()) ON CONFLICT(tenant_id,variation_id,revision_id) DO NOTHING`,[input.id,tenantId,variation.job_id,input.variationId,input.revisionId,input.actorMembershipId]);
  await db.$client.query(`UPDATE app.variation SET state='rejected' WHERE tenant_id=$1 AND id=$2 AND current_revision_id=$3`,[tenantId,input.variationId,input.revisionId]);
  if(inserted.rowCount)await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${input.actorMembershipId}`,eventType:"variation.rejected",subjectType:"variation",subjectRef:input.variationId,payload:{references:{revisionId:input.revisionId,rejectionId:input.id},classifications:{action:"commercial"}}}]);
  return input;
 }
}

const finalReviewCaptureV1 = z.object({version:z.literal("final-review-extra.v1"),proposal:z.unknown(),actorMembershipId:z.guid({ error: "Invalid uuid" }),price:z.unknown(),deviceId:z.string().min(1).max(200).nullable(),deviceCapturedAt:z.string().nullable()}).strict();
