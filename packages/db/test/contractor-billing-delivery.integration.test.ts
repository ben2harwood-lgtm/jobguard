import { pauseCommercialOutbound } from "./commercial-outbound-pause-fixture.js";
import { assertLp4SealedEvents } from "./lp4-writer-catchup-fixture.js";
import {afterAll,beforeAll,expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {ContractorBillingDelivery} from "../src/contractor-billing-delivery.js";
import type {OutboundAdapter} from "../src/outbox.js";
import {cluster,world,code} from "./contractor-billing-fixtures.js";
let c:Awaited<ReturnType<typeof cluster>>;beforeAll(async()=>{c=await cluster();},240000);afterAll(async()=>{await c?.close();});
it("E6-23 E6-24 outcome_unknown delivery is reconciled, never blindly retried",async()=>{
 const w=await world(c),batch=await w.exported(),v=await w.repo.read(w.ctx,w.session,w.s.jobId);let calls=0,reconciliations=0;
 const adapter:OutboundAdapter={name:"fake_sftp",supportsProviderDeduplication:true,async deliver(){calls++;return {kind:"outcome_unknown",code:"FICTIONAL_UNKNOWN"};},async reconcile(){reconciliations++;return "succeeded";}};
 const delivery=new ContractorBillingDelivery(c.runtime,new Map([[adapter.name,adapter]]));
 const action=await w.repo.approveDelivery(w.ctx,w.session,w.s.jobId,{version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_sftp",destination:"fictional.invalid",contentHash:v.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()});
 await delivery.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);await delivery.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);expect(calls).toBe(1);
 await delivery.reconcile(w.ctx,w.session,w.s.jobId,action.outboxActionId);expect(reconciliations).toBe(1);expect(calls).toBe(1);
 const after=await w.repo.read(w.ctx,w.session,w.s.jobId);
 expect(after.deliveries[0]).toMatchObject({status:"succeeded",outbox_action_id:action.outboxActionId});
 await assertLp4SealedEvents(c.admin, w.w.p.tenantId, "contractor.billing.delivery_claimed");
 // The screen offers export only to contracts on this job's own work orders.
 expect(after.clientContractIds).toEqual((await c.admin.query("SELECT DISTINCT contract_id::text id FROM app.work_order WHERE job_id=$1 ORDER BY 1",[w.s.jobId])).rows.map(r=>r.id));
 expect(after.clientContractIds.length).toBeGreaterThan(0);
});
it("E6-23 wrong content hash refuses before creating durable delivery",async()=>{const w=await world(c),batch=await w.exported();expect(await code(w.repo.approveDelivery(w.ctx,w.session,w.s.jobId,{version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:"0".repeat(64),expiresAt:new Date(Date.now()+3600000).toISOString()}))).toBe("BILLING_INVALID");});
it("E6-25 download retrieves only persisted authorized bytes after the fake action succeeds",async()=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const {BillingApplication}=await import("../../../apps/api/src/contractor/billing.application.js"),app=new BillingApplication(c.runtime);
 await expect(app.download(own.session,own.s.jobId,batch.batchId)).rejects.toMatchObject({code:"BILLING_NOT_FOUND"});
 await app.approveDelivery(own.session,own.s.jobId,{version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_download",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()});
 expect(await app.download(own.session,own.s.jobId,batch.batchId)).toEqual({csv:view.exports[0]!.csv,hash:view.exports[0]!.csvHash});
 expect((await app.read(own.session,own.s.jobId)).exports[0]).not.toHaveProperty("csv");
});
it("E6-24 an interrupted claim is inspected as unknown and reconciliation never sends",async()=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId),action=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()});
 const {withTenant}=await import("../src/index.js");await withTenant(c.runtime,own.ctx,db=>db.$client.query("SELECT app.cb_delivery_step($1,$2,$3,'claim','{}'::jsonb)",[own.session,own.s.jobId,action.outboxActionId]));
 let sends=0;const adapter:OutboundAdapter={name:"fake_api",supportsProviderDeduplication:true,async deliver(){sends++;return {kind:"succeeded",providerReference:"fictional"};},async reconcile(){return "unknown";}};
 const delivery=new ContractorBillingDelivery(c.runtime,new Map([[adapter.name,adapter]]));await delivery.execute(own.ctx,own.session,own.s.jobId,action.outboxActionId);await delivery.reconcile(own.ctx,own.session,own.s.jobId,action.outboxActionId);await delivery.execute(own.ctx,own.session,own.s.jobId,action.outboxActionId);
 expect(sends).toBe(0);expect((await own.repo.read(own.ctx,own.session,own.s.jobId)).deliveries[0]).toMatchObject({status:"outcome_unknown"});
});
it("M0-13a paused contractor delivery keeps its queued artifact and records no attempt or send",async()=>{
 const w=await world(c),batch=await w.exported(),view=await w.repo.read(w.ctx,w.session,w.s.jobId);
 const action=await w.repo.approveDelivery(w.ctx,w.session,w.s.jobId,{version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()});
 const before=(await c.admin.query("SELECT * FROM app.action_outbox WHERE id=$1",[action.outboxActionId])).rows;
 let calls=0;
 const adapter:OutboundAdapter={name:"fake_api",supportsProviderDeduplication:true,async deliver(){calls++;return {kind:"succeeded",providerReference:"fictional-pause"};},async reconcile(){return "unknown";}};
 const executor=new ContractorBillingDelivery(c.runtime,new Map([[adapter.name,adapter]]));
 const resume = await pauseCommercialOutbound(c.admin);
 try{
  await executor.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);
  await executor.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);
  expect(calls).toBe(0);
  expect((await c.admin.query("SELECT * FROM app.action_outbox WHERE id=$1",[action.outboxActionId])).rows).toEqual(before);
  expect((await c.admin.query("SELECT count(*)::int n FROM app.action_attempt WHERE action_id=$1",[action.outboxActionId])).rows).toEqual([{n:0}]);
 }finally{await resume();}
 await executor.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);
 await executor.execute(w.ctx,w.session,w.s.jobId,action.outboxActionId);
 expect(calls).toBe(1);
 expect((await w.repo.read(w.ctx,w.session,w.s.jobId)).deliveries[0]).toMatchObject({status:"succeeded"});
});

it("LATER-SAFETY-81 refuses another delivery for every sendable or uncertain outbox state without writes",async()=>{
 const {withTenant}=await import("../src/index.js");
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const input={version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()};
 const action=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input);
 const snapshot=async()=>{
  const tenant=own.w.p.tenantId;
  return (await c.admin.query(`SELECT
   (SELECT count(*)::int FROM app.action_outbox WHERE tenant_id=$1) outbox,
   (SELECT count(*)::int FROM app.billing_export_delivery WHERE tenant_id=$1) deliveries,
   (SELECT count(*)::int FROM app.command_receipt WHERE tenant_id=$1) commands,
   (SELECT count(*)::int FROM app.action_authorization WHERE tenant_id=$1) authorizations,
   (SELECT count(*)::int FROM app.decision WHERE tenant_id=$1) decisions`,[tenant])).rows;
 };
 for(const status of ["pending","executing","succeeded","retryable","outcome_unknown"]){
  // Owner-only fixture: exercise the authoritative outbox state, not a delivery projection.
  await c.admin.query("UPDATE app.action_outbox SET status=$1 WHERE tenant_id=$2 AND id=$3",[status,own.w.p.tenantId,action.outboxActionId]);
  const before=await snapshot(),next={...input,commandId:randomUUID(),channel:"fake_sftp",destination:"another.invalid"};
  await expect(withTenant(c.runtime,own.ctx,db=>db.$client.query("SELECT app.cb_delivery($1,$2,$3,$4::jsonb)",[own.session,own.s.jobId,next.commandId,JSON.stringify(next)]))).rejects.toMatchObject({message:"EXPORT_ALREADY_QUEUED",code:"23505"});
  expect(await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input)).toEqual(action);
  expect(await snapshot()).toEqual(before);
 }
});
it.each(["dead_letter","cancelled"])("LATER-SAFETY-81 %s allows a fresh command while both command replays retain their results",async(status)=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const input={version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()};
 const first=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input);
 await c.admin.query("UPDATE app.action_outbox SET status=$3 WHERE tenant_id=$1 AND id=$2",[own.w.p.tenantId,first.outboxActionId,status]);
 const retryInput={...input,commandId:randomUUID()},retry=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,retryInput);
 expect(retry.outboxActionId).not.toBe(first.outboxActionId);
 expect(await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input)).toEqual(first);
 expect(await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,retryInput)).toEqual(retry);
 expect(await code(own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{...input,commandId:randomUUID()}))).toBe("BILLING_CONFLICT");
 expect((await own.repo.read(own.ctx,own.session,own.s.jobId)).deliveries).toHaveLength(2);
 expect((await c.admin.query("SELECT count(*)::int n FROM app.action_outbox WHERE tenant_id=$1 AND action_type='billing_export'",[own.w.p.tenantId])).rows).toEqual([{n:2}]);
});
it("LATER-SAFETY-81 racing delivery approvals queue exactly one outbox action",async()=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const input={version:"billing-approve-delivery.v1",batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()};
 const results=await Promise.all([code(own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{...input,commandId:randomUUID()})),code(own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{...input,commandId:randomUUID()}))]);
 expect(results.sort()).toEqual(["BILLING_CONFLICT","ok"]);
 expect((await own.repo.read(own.ctx,own.session,own.s.jobId)).deliveries).toHaveLength(1);
 expect((await c.admin.query("SELECT count(*)::int n FROM app.action_outbox WHERE tenant_id=$1 AND action_type='billing_export'",[own.w.p.tenantId])).rows).toEqual([{n:1}]);
});

it.each(["pending","retryable"])("LATER-SAFETY-81 lapsed %s approval allows fresh delivery but remains unclaimable",async(status)=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const input={version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+2500).toISOString()};
 const first=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input);
 let calls=0;
 const adapter:OutboundAdapter={name:"fake_api",supportsProviderDeduplication:true,async deliver(){calls++;return status==="retryable"&&calls===1?{kind:"retryable",code:"FICTIONAL_RETRY"}:{kind:"succeeded",providerReference:"fictional-renewed"};},async reconcile(){return "unknown";}};
 const executor=new ContractorBillingDelivery(c.runtime,new Map([[adapter.name,adapter]]));
 if(status==="retryable")await executor.execute(own.ctx,own.session,own.s.jobId,first.outboxActionId);
 // Wait on the persisted approval's actual deadline, without changing its authorization or status.
 await c.admin.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM authorization_expires_at-clock_timestamp()))::double precision+0.05) FROM app.action_outbox WHERE id=$1",[first.outboxActionId]);
 const before=calls;
 expect(await code(executor.execute(own.ctx,own.session,own.s.jobId,first.outboxActionId))).toBe("BILLING_FORBIDDEN");
 expect(calls).toBe(before);
 const renewed=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{...input,commandId:randomUUID(),expiresAt:new Date(Date.now()+3600000).toISOString()});
 expect(renewed.outboxActionId).not.toBe(first.outboxActionId);
 expect(await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input)).toEqual(first);
 expect(await code(executor.execute(own.ctx,own.session,own.s.jobId,first.outboxActionId))).toBe("BILLING_FORBIDDEN");
 expect(calls).toBe(before);
 await executor.execute(own.ctx,own.session,own.s.jobId,renewed.outboxActionId);
 expect(calls).toBe(before+1);
 expect((await c.admin.query("SELECT status FROM app.action_outbox WHERE id=$1",[first.outboxActionId])).rows).toEqual([{status}]);
 expect((await c.admin.query("SELECT status FROM app.action_outbox WHERE id=$1",[renewed.outboxActionId])).rows).toEqual([{status:"succeeded"}]);
});
// H3-7.1 (docs/planning/enterprise-r1-h3-acceptance-v1.md; H1 step 12): finance export authority revoked while an approved export
// delivery is still pending (never tried) or retryable (tried once). The next attempt re-checks authority: it is refused before the
// adapter runs, the outbox row keeps its state, and the revoked finance member cannot approve a fresh delivery either.
it.each(["pending","retryable"])("H3-7.1 a %s export delivery is refused once the approving finance grant is revoked, without calling the adapter",async(status)=>{
 const own=await world(c),batch=await own.exported(),view=await own.repo.read(own.ctx,own.session,own.s.jobId);
 const input={version:"billing-approve-delivery.v1",commandId:randomUUID(),batchId:batch.batchId,channel:"fake_api",destination:"fictional.invalid",contentHash:view.exports[0]!.jsonHash,expiresAt:new Date(Date.now()+3600000).toISOString()};
 const approved=await own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,input);
 let calls=0;
 const adapter:OutboundAdapter={name:"fake_api",supportsProviderDeduplication:true,async deliver(){calls++;return {kind:"retryable",code:"FICTIONAL_RETRY"};},async reconcile(){return "succeeded";}};
 const executor=new ContractorBillingDelivery(c.runtime,new Map([[adapter.name,adapter]]));
 if(status==="retryable"){
  await executor.execute(own.ctx,own.session,own.s.jobId,approved.outboxActionId);expect(calls).toBe(1);
  // Make the retry due, so the refusal below is authority and not the one-minute backoff.
  await c.admin.query("UPDATE app.action_outbox SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[approved.outboxActionId]);
 }
 expect((await c.admin.query("SELECT status FROM app.action_outbox WHERE id=$1",[approved.outboxActionId])).rows).toEqual([{status}]);
 await c.admin.query("INSERT INTO app.role_grant_revocation(tenant_id,id,grant_id) VALUES($1,$2,$3)",[own.w.p.tenantId,randomUUID(),own.w.members.finance.grant]);
 const before=calls;
 expect(await code(executor.execute(own.ctx,own.session,own.s.jobId,approved.outboxActionId))).toBe("BILLING_FORBIDDEN");
 expect(calls).toBe(before);
 expect((await c.admin.query("SELECT status FROM app.action_outbox WHERE id=$1",[approved.outboxActionId])).rows).toEqual([{status}]);
 expect(await code(own.repo.approveDelivery(own.ctx,own.session,own.s.jobId,{...input,commandId:randomUUID()}))).toBe("BILLING_FORBIDDEN");
 expect((await c.admin.query("SELECT count(*)::int n FROM app.action_outbox WHERE tenant_id=$1 AND action_type='billing_export'",[own.w.p.tenantId])).rows).toEqual([{n:1}]);
});
