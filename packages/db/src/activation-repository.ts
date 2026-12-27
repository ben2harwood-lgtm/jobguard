import { lp3MutationHash } from "./lp3-operation.js";
import { FreeFirstJobPersistenceError } from "./free-first-job-repository.js";
import { activationTermsV1, switchLiveV3, type ActivationTermsV1 } from "@jobguard/core";
import { randomUUID } from "node:crypto";
import { ACTIVATION_POLICY_VERSION, ILLUSTRATIVE_BASE_PRINCIPAL_PENCE, PILOT_NO_CHARGE_TERMS, SYNTHETIC_DEMO_TERMS, assertSwitchLiveTerms, money, recoveryCap, simulatedSettlementV1, switchLiveV1 } from "@jobguard/core";
import type { AuditEventInput } from "./audit.js";
import type { CommandMutation, ConsequentialCommand } from "./commands.js";
import type { TenantTransaction } from "./tenant-context.js";
import type { Pool } from "pg";
import { UserCommandDispatcher } from "./commands.js";
import { DEMO_MEMBERSHIP_ID } from "./demo-seed.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

type DeploymentMode = "pilot_no_charge" | "synthetic_demo" | "production_billing";
const audit=(command:ConsequentialCommand,eventType:string,subjectRef:string,references:Record<string,string>,hash?:string):AuditEventInput=>({id:randomUUID(),version:"audit.v1",actorRef:`membership:${command.actorMembershipId}`,eventType,subjectType:"job",subjectRef,payload:{references,...(hash?{hashes:{acceptedDocumentHash:hash}}:{}),classifications:{action:"commercial"}}});

export class SwitchJobLiveMutation implements CommandMutation<Record<string,unknown>> {
  constructor(private readonly tenantId:string,private readonly deploymentMode:Exclude<DeploymentMode,"production_billing">,private readonly raw:unknown){}
  inputHash(command:ConsequentialCommand){return lp3MutationHash(this.tenantId,command.actorMembershipId,this.raw as Record<string,unknown>);}
  async mutate(db:TenantTransaction,command:ConsequentialCommand){const input=switchLiveV1.parse(this.raw);assertSwitchLiveTerms(input);
    if(input.mode!==this.deploymentMode)throw new Error("DEPLOYMENT_MODE_MISMATCH");
    const expectedAmount=input.mode==="synthetic_demo"?7900:null;
    if(command.action.actionType!=="job.switch_live"||command.subjectType!=="job"||command.subjectRef!==input.jobId||command.action.contentHash!==input.acceptedDocumentHash||command.action.aggregateRevision!==input.acceptedDocumentVersion||command.action.amountPence!==expectedAmount||command.action.currency!==(expectedAmount===null?null:"GBP")||command.action.policyVersion!==input.activationTermsVersion)throw new Error("EXACT_ACTIVATION_AUTHORIZATION_MISMATCH");
    await db.$client.query(`SELECT * FROM app.switch_job_live($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,[this.tenantId,input.activationId,input.capSnapshotId,input.syntheticObligationId,input.jobId,input.acceptedDocumentId,input.acceptedDocumentVersion,input.acceptedDocumentHash,input.expectedJobRevision,input.acceptedNetValuePence,input.recoveryCapPence,input.mode,input.activationTermsVersion,input.feePolicyVersion,command.actorMembershipId,input.activatedAt,command.commandId,command.authorizationId]);
    return{activationId:input.activationId,capSnapshotId:input.capSnapshotId,syntheticObligationId:input.syntheticObligationId,jobId:input.jobId,state:"live",mode:input.mode,acceptedNetValuePence:input.acceptedNetValuePence,recoveryCapPence:input.recoveryCapPence,label:input.mode==="pilot_no_charge"?"no charge":"illustrative only"};}
  auditEvents(_result:Record<string,unknown>,command:ConsequentialCommand){const input=switchLiveV1.parse(this.raw);return[audit(command,"job.switched_live",input.jobId,{activationId:input.activationId,capSnapshotId:input.capSnapshotId,acceptedDocumentId:input.acceptedDocumentId},input.acceptedDocumentHash)];}
}

export class RecordSimulatedSettlementMutation implements CommandMutation<Record<string,unknown>> {
  constructor(private readonly tenantId:string,private readonly deploymentMode:DeploymentMode,private readonly raw:unknown){}
  inputHash(command:ConsequentialCommand){return lp3MutationHash(this.tenantId,command.actorMembershipId,this.raw as Record<string,unknown>);}
  async mutate(db:TenantTransaction,command:ConsequentialCommand){if(this.deploymentMode!=="synthetic_demo")throw new Error("SIMULATED_SETTLEMENT_ENVIRONMENT_FORBIDDEN");const input=simulatedSettlementV1.parse(this.raw);
    if(command.action.actionType!=="synthetic_obligation.simulate_settlement"||command.subjectType!=="synthetic_obligation"||command.subjectRef!==input.obligationId||command.action.contentHash!==this.inputHash(command)||command.action.aggregateRevision!==1||command.action.recipient!==null||command.action.amountPence!==input.amountPence||command.action.currency!=="GBP"||command.action.policyVersion!=="synthetic_demo_illustrative.v1")throw new Error("EXACT_SIMULATION_AUTHORIZATION_MISMATCH");
    await db.$client.query(`SELECT * FROM app.record_simulated_settlement($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[this.tenantId,input.settlementId,input.obligationId,input.providerEventId,input.amountPence,input.simulatedAt,command.actorMembershipId,command.commandId,command.authorizationId]);return{settlementId:input.settlementId,obligationId:input.obligationId,label:"simulated — not collected"};}
  auditEvents(_result:Record<string,unknown>,command:ConsequentialCommand){const input=simulatedSettlementV1.parse(this.raw);return[audit(command,"synthetic_obligation.simulated_settlement",input.obligationId,{settlementId:input.settlementId,providerEventId:input.providerEventId})];}
}

export class SwitchJobLiveV3Mutation implements CommandMutation<Record<string,unknown>> {
 constructor(private readonly tenantId:string,private readonly raw:unknown,private readonly scenario="no_charge"){}
 async lock(db:TenantTransaction){
  const input=switchLiveV3.parse(this.raw);
  // Dispatcher rechecks active owner membership before calling this hook,
  // including on receipt replay. The runtime role has no UPDATE privilege on app.job, so this
  // cannot take a row lock; app.switch_job_live_v3 locks the job FOR UPDATE inside the routine.
  const job=(await db.$client.query(`SELECT id FROM app.job WHERE tenant_id=$1 AND id=$2`,[this.tenantId,input.jobId])).rows[0];
  if(!job)throw new Error("NOT_FOUND");
 }
 async mutate(db:TenantTransaction,command:ConsequentialCommand){
  const input=switchLiveV3.parse(this.raw);
  if(this.scenario!=="no_charge"){
   // A semantic replay can use a new command ID. The saved terms still rule out changing its scenario.
   const started=await db.$client.query("SELECT 1 FROM app.job_activation_terms WHERE tenant_id=$1 AND job_id=$2",[this.tenantId,input.jobId]);
   throw new Error(started.rowCount ? "COMMAND_CONFLICT" : "V3_NO_CHARGE_SCENARIO_REQUIRED");
  }
  if(command.action.actionType!=="job.switch_live"||command.subjectType!=="job"||command.subjectRef!==input.jobId||command.action.contentHash!==input.acceptedDocumentHash||command.action.aggregateRevision!==input.acceptedDocumentVersion||command.action.amountPence!==null||command.action.currency!==null||command.action.recipient!==null||command.action.policyVersion!=="synthetic_demo_activation.v3")throw new Error("EXACT_ACTIVATION_AUTHORIZATION_MISMATCH");
  const row=(await db.$client.query(`SELECT * FROM app.switch_job_live_v3($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[this.tenantId,input.activationId,input.termsId,input.jobId,input.acceptedDocumentId,input.acceptedDocumentVersion,input.acceptedDocumentHash,input.expectedJobRevision,command.actorMembershipId,command.commandId,command.authorizationId])).rows[0];
  return {jobId:input.jobId,activationId:row.activation_id,termsId:row.id,state:"live"};
 }
 auditEvents(result:Record<string,unknown>,command:ConsequentialCommand){const input=switchLiveV3.parse(this.raw);return[audit(command,"job.switched_live",input.jobId,{activationId:String(result.activationId),termsId:String(result.termsId),acceptedDocumentId:input.acceptedDocumentId},input.acceptedDocumentHash)];}
}
export type PracticeActivationView={version:1;environment:"synthetic_demo";jobId:string;jobStatus:string;jobRevision:number;savedV1Sample:boolean;terms:ActivationTermsV1|null;activation:null|{id:string;acceptedDocumentId:string;acceptedDocumentVersion:number;acceptedDocumentHash:string;acceptedNetPence:number;recoveryCapPence:number|null;policyVersion:string;scenario:"no_charge"|"simulated_base_obligation";baseStatus:string;baseCreditPence:0;activatedAt:string};effects:{activations:number;termsRows:number;capSnapshots:number;simulatedObligations:number;settlements:number;platformJournals:number;realExternalActions:0}};
const termsFromRow=(row:any):ActivationTermsV1=>activationTermsV1.parse({version:row.version,id:row.id,tenantId:row.tenant_id,jobId:row.job_id,activationId:row.activation_id,baselineQuoteVersionId:row.baseline_quote_version_id,baselineDocumentVersion:row.baseline_document_version,baselineDocumentHash:row.baseline_document_hash,acceptedNetPence:Number(row.accepted_net_pence),highestSentNetPence:Number(row.highest_sent_net_pence),smallJob:row.small_job,policyVersion:row.policy_version,commercialTrack:row.commercial_track,trialPlanContext:row.trial_plan_context,activatedAt:new Date(row.activated_at).toISOString()});
/** Both generations share the authenticated application boundary. New captures always use v3. */
export class PracticeActivationRepository{
 constructor(private readonly pool:Pool){}
 async view(context:VerifiedTenantContext,jobId:string):Promise<PracticeActivationView>{return withTenant(this.pool,context,async db=>{
  const job=(await db.$client.query<any>(`SELECT status,revision,saved_v1_sample FROM app.job WHERE tenant_id=$1 AND id=$2`,[context.tenantId,jobId])).rows[0];if(!job)throw new Error("NOT_FOUND");
  const row=(await db.$client.query<any>(`SELECT a.*,coalesce(c.accepted_net_value_pence,t.accepted_net_pence) accepted_net_value_pence,c.recovery_cap_pence,o.principal_pence FROM app.job_activation a LEFT JOIN app.cap_snapshot c ON(c.tenant_id,c.activation_id)=(a.tenant_id,a.id) LEFT JOIN app.job_activation_terms t ON(t.tenant_id,t.activation_id)=(a.tenant_id,a.id) LEFT JOIN app.synthetic_obligation o ON(o.tenant_id,o.activation_id)=(a.tenant_id,a.id) WHERE a.tenant_id=$1 AND a.job_id=$2`,[context.tenantId,jobId])).rows[0]??null;
  const termsRow=(await db.$client.query(`SELECT * FROM app.job_activation_terms WHERE tenant_id=$1 AND job_id=$2`,[context.tenantId,jobId])).rows[0];
  const terms=termsRow?termsFromRow(termsRow):null;
  const counts=(await db.$client.query<any>(`SELECT (SELECT count(*)::int FROM app.job_activation WHERE tenant_id=$1 AND job_id=$2) activations,(SELECT count(*)::int FROM app.job_activation_terms WHERE tenant_id=$1 AND job_id=$2) terms_rows,(SELECT count(*)::int FROM app.cap_snapshot WHERE tenant_id=$1 AND job_id=$2) cap_snapshots,(SELECT count(*)::int FROM app.synthetic_obligation WHERE tenant_id=$1 AND job_id=$2) simulated_obligations,(SELECT count(*)::int FROM app.simulated_settlement_event WHERE tenant_id=$1 AND job_id=$2) settlements,(SELECT count(*)::int FROM app.journal WHERE tenant_id=$1) platform_journals`,[context.tenantId,jobId])).rows[0];
  return{version:1,environment:"synthetic_demo",jobId,jobStatus:job.status,jobRevision:Number(job.revision),savedV1Sample:job.saved_v1_sample,terms,activation:row?{id:row.id,acceptedDocumentId:row.accepted_document_id,acceptedDocumentVersion:Number(row.accepted_document_version),acceptedDocumentHash:row.accepted_document_hash,acceptedNetPence:Number(row.accepted_net_value_pence),recoveryCapPence:row.recovery_cap_pence===null?null:Number(row.recovery_cap_pence),policyVersion:row.fee_policy_version,scenario:row.principal_pence?"simulated_base_obligation":"no_charge",baseStatus:terms?"No real charge":row.mode==="synthetic_demo"?"Simulated obligation £79.00 — unpaid":"No real charge",baseCreditPence:0,activatedAt:new Date(row.activated_at).toISOString()}:null,effects:{activations:counts.activations,termsRows:counts.terms_rows,capSnapshots:counts.cap_snapshots,simulatedObligations:counts.simulated_obligations,settlements:counts.settlements,platformJournals:counts.platform_journals,realExternalActions:0}};
 });}
 async start(context:VerifiedTenantContext,jobId:string,input:{commandId:string;scenario:"no_charge"|"simulated_base_obligation"}){
  const current=await this.view(context,jobId);if(current.savedV1Sample||current.activation?.policyVersion==="reference_fee_policy_v1")return this.startLegacy(context,jobId,input);
  const accepted=await withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT j.status,j.revision,j.accepted_quote_version_id,d.document_version,d.content_hash FROM app.job j LEFT JOIN app.quote_document_version d ON(d.tenant_id,d.job_id,d.id)=(j.tenant_id,j.id,j.accepted_quote_version_id) WHERE j.tenant_id=$1 AND j.id=$2`,[context.tenantId,jobId])).rows[0]);
  if(!accepted||!accepted.accepted_quote_version_id||(!current.terms&&accepted.status!=="accepted")){
   // A concurrent first activation may have committed between the view above and this read; return it instead of failing.
   const winner=await this.view(context,jobId);if(winner.terms)return winner;
   throw new Error("ACCEPTED_PRICED_QUOTE_REQUIRED");
  }
  const activation={version:"switch-live.v3",activationId:randomUUID(),termsId:randomUUID(),jobId,acceptedDocumentId:accepted.accepted_quote_version_id,acceptedDocumentVersion:Number(accepted.document_version),acceptedDocumentHash:accepted.content_hash,expectedJobRevision:Number(accepted.revision)};
  await new UserCommandDispatcher(this.pool).dispatch(context,{version:"command.v1",commandId:input.commandId,commandType:"job.switch_live",semanticKey:`practice-start-v3:${jobId}:${input.scenario}`,actorMembershipId:DEMO_MEMBERSHIP_ID,subjectType:"job",subjectRef:jobId,action:{actionType:"job.switch_live",recipient:null,contentHash:accepted.content_hash,aggregateRevision:Number(accepted.document_version),amountPence:null,currency:null,policyVersion:"synthetic_demo_activation.v3",expiresAt:new Date("2099-01-01T00:00:00.000Z")}},new SwitchJobLiveV3Mutation(context.tenantId,activation,input.scenario));
  return this.view(context,jobId);
 }
  private async startLegacy(context:VerifiedTenantContext,jobId:string,input:{commandId:string;scenario:"no_charge"|"simulated_base_obligation"}){const current=await this.view(context,jobId);if(current.activation)return current;const accepted=await withTenant(this.pool,context,async db=>(await db.$client.query<any>(`SELECT j.status,j.revision,j.accepted_quote_version_id,d.document_version,d.content_hash,(d.snapshot->>'netPence')::bigint net_pence FROM app.job j LEFT JOIN app.quote_document_version d ON(d.tenant_id,d.id)=(j.tenant_id,j.accepted_quote_version_id) WHERE j.tenant_id=$1 AND j.id=$2`,[context.tenantId,jobId])).rows[0]);
  if(!accepted||accepted.status!=="accepted"||!accepted.accepted_quote_version_id){
   // UIWIRE-5: a concurrent first start may have committed between the view above and this read; return it instead
   // of failing, exactly as start() does for v3.
   const winner=await this.view(context,jobId);if(winner.activation)return winner;
   throw new Error("ACCEPTED_PRICED_QUOTE_REQUIRED");
  }
  const mode=input.scenario==="simulated_base_obligation"?"synthetic_demo" as const:"pilot_no_charge" as const;const net=Number(accepted.net_pence),cap=recoveryCap(money(net)).pence,terms=mode==="synthetic_demo"?SYNTHETIC_DEMO_TERMS:PILOT_NO_CHARGE_TERMS;const activation={version:"switch-live.v1" as const,activationId:randomUUID(),capSnapshotId:randomUUID(),syntheticObligationId:mode==="synthetic_demo"?randomUUID():null,jobId,acceptedDocumentId:accepted.accepted_quote_version_id,acceptedDocumentVersion:Number(accepted.document_version),acceptedDocumentHash:accepted.content_hash,expectedJobRevision:Number(accepted.revision),acceptedNetValuePence:net,recoveryCapPence:cap,mode,activationTermsVersion:terms,feePolicyVersion:ACTIVATION_POLICY_VERSION,activatedAt:new Date()};
  try{await new UserCommandDispatcher(this.pool).dispatch(context,{version:"command.v1",commandId:input.commandId,commandType:"job.switch_live",semanticKey:`practice-start:${jobId}`,actorMembershipId:DEMO_MEMBERSHIP_ID,subjectType:"job",subjectRef:jobId,action:{actionType:"job.switch_live",recipient:null,contentHash:accepted.content_hash,aggregateRevision:Number(accepted.document_version),amountPence:mode==="synthetic_demo"?ILLUSTRATIVE_BASE_PRINCIPAL_PENCE:null,currency:mode==="synthetic_demo"?"GBP":null,policyVersion:terms,expiresAt:new Date("2099-01-01T00:00:00.000Z")}},new SwitchJobLiveMutation(context.tenantId,mode,activation));}catch(error){
   // app.switch_job_live locks the job row FOR UPDATE, so a second start is only refused after the first has
   // committed or rolled back. One read is enough: no fixed wait.
   const winner=await this.view(context,jobId);if(winner.activation)return winner;throw error}return this.view(context,jobId);}
}

/** MON-3-P-B checked transaction seam. Not selected by the existing practice facade.
 * C must compose its clock/conversion guarantees before any admission can succeed.
 * Dispatcher retains current owner/exact approval/replay and audit-last ordering.
 */
export class DisabledFreeFirstJobActivationMutation implements CommandMutation<Record<string,unknown>> {
 constructor(private readonly tenantId:string,private readonly digest:string,private readonly raw:unknown){}
 private input(){
  const parsed=switchLiveV3.safeParse(this.raw);
  if(!parsed.success)throw new FreeFirstJobPersistenceError("INVALID_FREE_FIRST_JOB_INPUT");
  return parsed.data;
 }
 async lock(db:TenantTransaction,command:ConsequentialCommand){
  if(process.env.JOBGUARD_ENV!=="synthetic_demo")throw new FreeFirstJobPersistenceError("FREE_FIRST_JOB_SYNTHETIC_ONLY");
  // Tenant lock and persisted-session/owner check precede receipt lookup, including replay.
  const row=(await db.$client.query("SELECT app.mon3_owner($1,$2) actor",[this.tenantId,this.digest])).rows[0];
  if(row?.actor!==command.actorMembershipId)throw new FreeFirstJobPersistenceError("FREE_FIRST_JOB_ACCESS_DENIED");
  if(process.env.JOBGUARD_ENV!=="synthetic_demo")throw new FreeFirstJobPersistenceError("FREE_FIRST_JOB_SYNTHETIC_ONLY");
 }
 async mutate(db:TenantTransaction,command:ConsequentialCommand):Promise<Record<string,unknown>>{
  if(process.env.JOBGUARD_ENV!=="synthetic_demo")throw new FreeFirstJobPersistenceError("FREE_FIRST_JOB_SYNTHETIC_ONLY");
  const input=this.input();
  if(command.action.actionType!=="job.switch_live"||command.subjectType!=="job"||command.subjectRef!==input.jobId||command.action.contentHash!==input.acceptedDocumentHash||command.action.aggregateRevision!==input.acceptedDocumentVersion||command.action.amountPence!==null||command.action.currency!==null||command.action.recipient!==null||command.action.policyVersion!=="synthetic_demo_activation.v3")throw new FreeFirstJobPersistenceError("EXACT_ACTIVATION_AUTHORIZATION_MISMATCH");
  await db.$client.query("SELECT app.mon3_admit($1,$2,$3,$4::jsonb)",[this.tenantId,this.digest,command.commandId,JSON.stringify({...input,version:"trial-admission.v1",authorizationId:command.authorizationId})]);
  throw new FreeFirstJobPersistenceError("FREE_FIRST_JOB_ADMISSION_DISABLED_AWAITING_C");
 }
 auditEvents(result:Record<string,unknown>,command:ConsequentialCommand):AuditEventInput[]{
  // Dispatcher cannot reach this while mutate always refuses. C must retain audit-last.
  const input=this.input();
  return [audit(command,"job.switched_live",input.jobId,{activationId:String(result.activationId),termsId:String(result.termsId),acceptedDocumentId:input.acceptedDocumentId},input.acceptedDocumentHash)];
 }
}
