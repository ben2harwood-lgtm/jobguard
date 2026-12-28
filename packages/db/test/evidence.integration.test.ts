import { syntheticSpeechAudio } from "@jobguard/core";
import { rolledBack } from "./upgrade-proof-utils.js";
import { verifiedTenantContextFromMembership } from "../src/tenant-context.js";
import { testTenantContext, testBoundTenantContext } from "./tenant-context-test-utils.js";
import { importWatchdogFixtureJob } from "./watchdog-fixtures.js";
import { closeTestPools, freePort, installLegacySyntheticPartyFixtures } from "./pool-test-utils.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import EmbeddedPostgres from "embedded-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrivateVersionedStorage, StoredObject } from "@jobguard/storage";
import { NativeCaptureUploadApplication } from "../../../apps/api/src/native-capture-upload.application.js";
import { IdentityApplication } from "../../../apps/api/src/auth/identity.application.js";
import { PersistedAuthProvider } from "../../../apps/api/src/auth/persisted-auth-provider.js";
import { NativeCaptures } from "../../../apps/mobile/src/capture.js";
import { NativeCaptureUpload } from "../../../apps/mobile/src/capture-upload.js";
import { WorkspaceDocument } from "../../../apps/mobile/src/workspace-document.js";
import { EncryptedMediaStore, OfflineCaptureLease, webCryptoMediaCipher, type MediaFilePort } from "../../../apps/mobile/src/encrypted-media.js";
import { MEDIA_MAX_BYTES } from "../../../apps/mobile/src/lifecycle-contracts.js";
import { hasCompleteImage } from "../src/evidence.js";
import { EvidenceError, EvidenceService, ProofCommandService, ResumableEvidenceService, IdentityRepository, generatePracticePng, migrate, withTenant } from "../src/index.js";

const TENANT="71000000-0000-4000-8000-000000000001", OTHER="71000000-0000-4000-8000-000000000002";
const MEMBER="74000000-0000-4000-8000-000000000001";
const JOB="72000000-0000-4000-8000-000000000001", SCOPE="73000000-0000-4000-8000-000000000001";
let context=testTenantContext(TENANT), otherContext=testTenantContext(OTHER);
const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
function validPng(){const crc=(bytes:Buffer)=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let i=0;i<8;i++)value=(value>>>1)^((value&1)?0xedb88320:0)}return(value^0xffffffff)>>>0};const chunk=(type:string,data:Buffer)=>{const name=Buffer.from(type),out=Buffer.alloc(data.length+12);out.writeUInt32BE(data.length);name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc(Buffer.concat([name,data])),8+data.length);return out};const header=Buffer.alloc(13);header.writeUInt32BE(1,0);header.writeUInt32BE(1,4);header[8]=8;header[9]=2;return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",header),chunk("IDAT",deflateSync(Buffer.from([0,20,30,40]))),chunk("IEND",Buffer.alloc(0))])}

class MemoryVersionedStorage implements PrivateVersionedStorage {
  versions=new Map<string,StoredObject>(); deleted:string[]=[];
  put(key:string,versionId:string,bytes:Uint8Array,contentType="image/png"){this.versions.set(`${key}:${versionId}`,{key,versionId,bytes,byteLength:bytes.length,contentType});}
  async createUploadUrl({key,expiresInSeconds}:{key:string;contentType:string;expiresInSeconds:number}){return `memory://put/${key}?expires=${expiresInSeconds}`;}
  async createDownloadUrl({key,versionId,expiresInSeconds}:{key:string;versionId:string;expiresInSeconds:number}){return `memory://get/${key}?version=${versionId}&expires=${expiresInSeconds}`;}
  async readExactVersion(key:string,versionId:string){const value=this.versions.get(`${key}:${versionId}`);if(!value)throw new Error("not found");return value;}
  async deleteExactVersion(key:string,versionId:string){this.deleted.push(`${key}:${versionId}`);this.versions.delete(`${key}:${versionId}`);}
}
let postgres:EmbeddedPostgres,admin:Pool,runtime:Pool,dir:string;const storage=new MemoryVersionedStorage();let service:EvidenceService,proof:ProofCommandService;
beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),"jobguard-evidence-pg16-"));const port=await freePort(56500,300);postgres=new EmbeddedPostgres({databaseDir:dir,port,user:"postgres",password:"synthetic-test-only",persistent:false,createPostgresUser:process.getuid?.()===0,initdbFlags:["--lc-messages=C","--encoding=UTF8"],onLog:()=>undefined});await postgres.initialise();await postgres.start();admin=new Pool({host:"127.0.0.1",port,database:"postgres",user:"postgres",password:"synthetic-test-only"});await migrate(admin);await installLegacySyntheticPartyFixtures(admin);await admin.query("INSERT INTO control_plane.tenant(id) VALUES($1),($2)",[TENANT,OTHER]);await admin.query("INSERT INTO identity.identity_user(id) VALUES('75000000-0000-4000-8000-000000000001')");await admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES('76000000-0000-4000-8000-000000000001',$1,'Synthetic')",[TENANT]);await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($2,$1,'76000000-0000-4000-8000-000000000001','75000000-0000-4000-8000-000000000001','owner')",[TENANT,MEMBER]);await importWatchdogFixtureJob(admin,TENANT,JOB,"Synthetic stage");await admin.query("INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES($3,$1,$2,'confirmed')",[TENANT,JOB,SCOPE]);await admin.query("INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id,stage) VALUES($1,$2,$3,'in_progress')",[TENANT,JOB,SCOPE]);await admin.query(`CREATE ROLE jobguard_evidence_login LOGIN PASSWORD 'synthetic-runtime-only' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS`);await admin.query("GRANT jobguard_runtime TO jobguard_evidence_login");runtime=new Pool({host:"127.0.0.1",port,database:"postgres",user:"jobguard_evidence_login",password:"synthetic-runtime-only"});service=new EvidenceService(runtime,storage);proof=new ProofCommandService(runtime,storage);},60_000);
beforeAll(async()=>{
 context=await testBoundTenantContext(admin,TENANT,MEMBER);
 const user=randomUUID(),account=randomUUID(),member=randomUUID();
 await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)",[user]);
 await admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES($1,$2,'Fictional evidence peer')",[account,OTHER]);
 await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')",[member,OTHER,account,user]);
 otherContext=await testBoundTenantContext(admin,OTHER,member);
});
afterAll(async()=>{await closeTestPools(runtime,admin);await postgres?.stop();await rm(dir,{recursive:true,force:true});});

async function begin(bytes:Uint8Array,overrides:Record<string,unknown>={}){return service.beginUpload(context,{jobId:JOB,scopeItemId:SCOPE,expectedSha256:hash(bytes),contentType:"image/png",maximumBytes:100,expiresAt:new Date(Date.now()+60_000),...overrides});}

describe("verified evidence lifecycle",()=>{
 it("refuses preview keys from another tenant or original before reading storage or inserting a preview",async()=>{
  const bytes=validPng();const upload=await begin(bytes);
  storage.put(upload.objectKey,"v1",bytes);
  await service.finalize(context,{uploadId:upload.id,objectVersionId:"v1",evidenceType:"site_photo"});
  const otherUpload=await begin(bytes);
  const keys=[`tenants/${OTHER}/uploads/${upload.id}/original/preview`,`${otherUpload.objectKey}/preview`];
  for(const objectKey of keys){
   const id=randomUUID();storage.put(objectKey,"pv1",bytes);
   const read=vi.spyOn(storage,"readExactVersion");
   try{
    await expect(service.registerPreview(context,{id,originalEvidenceId:upload.id,objectKey,objectVersionId:"pv1",contentType:"image/png",maximumBytes:100})).rejects.toMatchObject({name:"EvidenceError",code:"OBJECT_INVALID",message:"invalid_preview"});
    expect(read).not.toHaveBeenCalled();
    expect((await admin.query("SELECT id FROM app.evidence_object WHERE id=$1 OR (tenant_id=$2 AND original_evidence_id=$3)",[id,TENANT,upload.id])).rows).toEqual([]);
   }finally{read.mockRestore();}
  }
 });
 it("forces RLS and forbids mutation of DB-backed synthetic originals",async()=>{const catalogs=await admin.query(`SELECT relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) owner FROM pg_class WHERE oid='app.synthetic_evidence_original'::regclass`);expect(catalogs.rows[0]).toEqual({relrowsecurity:true,relforcerowsecurity:true,owner:"jobguard_migration"});await expect(withTenant(runtime,context,db=>db.$client.query("UPDATE app.synthetic_evidence_original SET bytes=$1 WHERE tenant_id=$2",[Buffer.from([1]),TENANT]))).rejects.toMatchObject({code:"42501"});await expect(withTenant(runtime,context,db=>db.$client.query(`INSERT INTO app.synthetic_evidence_original(tenant_id,upload_id,job_id,scope_item_id,object_key,object_version_id,environment,content_type,bytes) VALUES($1,$2,$3,$4,'x','v','synthetic_demo','image/png',$5)`,[TENANT,randomUUID(),randomUUID(),SCOPE,Buffer.from([1])]))).rejects.toBeTruthy()});
 it("registers one immutable exact version across finalization retries and overwrites",async()=>{const original=validPng();const upload=await begin(original,{deviceCapturedAt:new Date("2026-01-01T00:00:00Z")});storage.put(upload.objectKey,"v1",original);const first=await service.finalize(context,{uploadId:upload.id,objectVersionId:"v1",evidenceType:"site_photo"});storage.put(upload.objectKey,"v2",new Uint8Array([9,9,9]));const second=await service.finalize(context,{uploadId:upload.id,objectVersionId:"v1",evidenceType:"site_photo"});expect(second.id).toBe(first.id);expect(first.object_version_id).toBe("v1");expect(first.sha256.trim()).toBe(hash(original));expect((await storage.readExactVersion(upload.objectKey,"v1")).bytes).toEqual(original);expect(first.device_captured_at).toEqual(new Date("2026-01-01T00:00:00Z"));expect(first.server_received_at).not.toEqual(first.device_captured_at);expect(first.server_verified_at).toBeInstanceOf(Date);const previewBytes=new Uint8Array([3,2,1]);const previewKey=`${upload.objectKey}/preview`;storage.put(previewKey,"pv1",previewBytes);const preview=await service.registerPreview(context,{id:randomUUID(),originalEvidenceId:upload.id,objectKey:previewKey,objectVersionId:"pv1",contentType:"image/png",maximumBytes:10});expect(preview.kind).toBe("preview");expect(preview.original_evidence_id).toBe(upload.id);expect(preview.sha256.trim()).toBe(hash(previewBytes));expect(preview.sha256.trim()).not.toBe(first.sha256.trim());expect(first.object_version_id).toBe("v1");await expect(withTenant(runtime,context,db=>db.$client.query("UPDATE app.evidence_object SET sha256=$1",["0".repeat(64)]))).rejects.toMatchObject({code:"42501"});});
 it.each([{name:"hash",bytes:[1],opts:{expectedSha256:"0".repeat(64)},type:"image/png",max:100,version:"v1",error:"wrong_hash"},{name:"type",bytes:[2],opts:{},type:"image/jpeg",max:100,version:"v1",error:"wrong_type"},{name:"size",bytes:[1,2,3],opts:{maximumBytes:2},type:"image/png",max:2,version:"v1",error:"size_exceeded"},{name:"version",bytes:[4],opts:{},type:"image/png",max:100,version:"missing",error:"missing_version"}])("rejects wrong $name and it cannot prove work",async({bytes,opts,type,version,error})=>{const data=new Uint8Array(bytes);const upload=await begin(data,opts);if(version!=="missing")storage.put(upload.objectKey,version,data,type);await expect(service.finalize(context,{uploadId:upload.id,objectVersionId:version,evidenceType:"site_photo"})).rejects.toThrow(error);await expect(service.linkAndAssertProof(context,{id:randomUUID(),evidenceId:upload.id,jobId:JOB,scopeItemId:SCOPE,requiredEvidenceType:"site_photo"})).rejects.toBeInstanceOf(EvidenceError);});
 it.each([["truncated PNG header",new Uint8Array([137,80,78,71,13,10,26,10])],["corrupt PNG bytes",new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,255])]])("rejects %s after byte/type/hash checks",async(_name,bytes)=>{const upload=await begin(bytes);storage.put(upload.objectKey,"bad-v1",bytes);await expect(service.finalize(context,{uploadId:upload.id,objectVersionId:"bad-v1",evidenceType:"site_photo"})).rejects.toThrow("corrupt_image");});
 it("unfinished, cross-tenant, wrong job/scope/type, and rejected evidence cannot prove work",async()=>{const data=validPng();const pending=await begin(data);await expect(service.linkAndAssertProof(context,{id:randomUUID(),evidenceId:pending.id,jobId:JOB,scopeItemId:SCOPE,requiredEvidenceType:"site_photo"})).rejects.toThrow();storage.put(pending.objectKey,"v1",data);await service.finalize(context,{uploadId:pending.id,objectVersionId:"v1",evidenceType:"site_photo"});for(const candidate of [{ctx:otherContext,job:JOB,scope:SCOPE,type:"site_photo"},{ctx:context,job:randomUUID(),scope:SCOPE,type:"site_photo"},{ctx:context,job:JOB,scope:randomUUID(),type:"site_photo"},{ctx:context,job:JOB,scope:SCOPE,type:"receipt"}])await expect(service.linkAndAssertProof(candidate.ctx,{id:randomUUID(),evidenceId:pending.id,jobId:candidate.job,scopeItemId:candidate.scope,requiredEvidenceType:candidate.type})).rejects.toThrow();});
 it("authorizes exact-version downloads only for the owning tenant and identity",async()=>{const data=validPng();const upload=await begin(data);storage.put(upload.objectKey,"v9",data);await service.finalize(context,{uploadId:upload.id,objectVersionId:"v9",evidenceType:"site_photo"});await expect(service.authorizedDownloadUrl(context,{evidenceId:upload.id,jobId:JOB,scopeItemId:SCOPE,expiresInSeconds:30})).resolves.toContain("version=v9");await expect(service.authorizedDownloadUrl(otherContext,{evidenceId:upload.id,jobId:JOB,scopeItemId:SCOPE,expiresInSeconds:30})).rejects.toThrow("EVIDENCE_NOT_AUTHORIZED");await expect(service.authorizedDownloadUrl(context,{evidenceId:upload.id,jobId:randomUUID(),scopeItemId:SCOPE,expiresInSeconds:30})).rejects.toThrow();});
 it("cleans only expired transient orphan versions",async()=>{const old=new Date(Date.now()-1000);const transient=await begin(new Uint8Array([1]),{expiresAt:old});storage.put(transient.objectKey,"old",new Uint8Array([1]));await withTenant(runtime,context,db=>db.$client.query("UPDATE app.evidence_upload SET state='quarantined',object_version_id='old' WHERE tenant_id=$1 AND id=$2",[TENANT,transient.id]));await begin(new Uint8Array([2]),{expiresAt:old,retentionClass:"standard_evidence"});expect(await service.cleanupExpiredOrphans(context)).toBe(1);expect(storage.deleted).toContain(`${transient.objectKey}:old`);});
 it("gates concurrent completion, audits only identity/hash, and raises rework on invalidation",async()=>{const bytes=validPng();const upload=await begin(bytes);storage.put(upload.objectKey,"proof-v1",bytes);await service.finalize(context,{uploadId:upload.id,objectVersionId:"proof-v1",evidenceType:"completion_photo"});const command={version:"proof.complete.v1" as const,commandId:randomUUID(),actorMembershipId:MEMBER,jobId:JOB,scopeItemId:SCOPE,stage:"completion",evidenceId:upload.id,requiredEvidenceType:"completion_photo",decisionId:null};const [a,b]=await Promise.all([proof.complete(context,command),proof.complete(context,command)]);expect(a).toEqual(b);await withTenant(runtime,context,async db=>{expect((await db.$client.query("SELECT * FROM app.stage_completion")).rows).toHaveLength(1);const audit=(await db.$client.query<{payload:Record<string,unknown>}>("SELECT payload FROM app.audit_event WHERE event_type='proof.completed'")).rows[0]!;expect(JSON.stringify(audit.payload)).toContain(hash(bytes));expect(JSON.stringify(audit.payload)).not.toContain(Buffer.from(bytes).toString("base64"));});await proof.invalidate(context,{version:"proof.invalidate.v1",commandId:randomUUID(),actorMembershipId:MEMBER,evidenceId:upload.id,reasonCode:"object_revoked"});await withTenant(runtime,context,async db=>{expect((await db.$client.query("SELECT event_type FROM app.stage_review_event")).rows).toEqual([{event_type:"proof_rework_required"}]);expect((await db.$client.query("SELECT * FROM app.stage_completion")).rows).toHaveLength(1);});await withTenant(runtime,otherContext,async db=>expect((await db.$client.query("SELECT * FROM app.stage_completion")).rows).toEqual([]));});

});

// M3-5 server slice: real runtime/RLS, deterministic in-database transfer only.
describe("dark resumable evidence", () => {
 const member = { tenantId: TENANT, membershipId: MEMBER,
  identityUserId: "75000000-0000-4000-8000-000000000001" } as Parameters<typeof verifiedTenantContextFromMembership>[0];
 const actor = { membershipId: member.membershipId, identityUserId: member.identityUserId };
 async function transfer() {
  const { ResumableEvidenceService } = await import("../src/resumable-evidence.js");
  const resumable = new ResumableEvidenceService(runtime, true), bytes = validPng();
  const uploadId = randomUUID(), scope = randomUUID();
  await admin.query("INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES($3,$1,$2,'confirmed')",[TENANT,JOB,scope]);
  await admin.query("INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id,stage) VALUES($1,$2,$3,'in_progress')",[TENANT,JOB,scope]);
  const input = { version: "resumable-evidence.v1", uploadId, jobId: JOB, actorMembershipId: MEMBER };
  const begun = await resumable.begin(context,actor,{ version: input.version, id: uploadId, jobId: JOB,
   actorMembershipId: MEMBER, scopeItemId: scope, expectedSha256: hash(bytes), contentType: "image/png",
   maximumBytes: bytes.length, deviceCapturedAt: new Date("2000-01-01"), expiresAt: new Date(Date.now()+60_000) });
  return { ResumableEvidenceService, resumable, bytes, input, begun, scope };
 }
 it("refuses another active member and rechecks the session member's revocation", async () => {
  const f = await transfer(), otherMember = randomUUID(), otherUser = randomUUID();
  await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [otherUser]);
  await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,'76000000-0000-4000-8000-000000000001',$3,'owner')", [otherMember,TENANT,otherUser]);
  await expect(f.resumable.status(context,actor,{...f.input,actorMembershipId:otherMember})).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(f.resumable.append(context,actor,{...f.input,actorMembershipId:otherMember,offset:0,bytes:f.bytes})).rejects.toMatchObject({code:"NOT_FOUND"});
  await admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE id=$1",[MEMBER]);
  try {
   await expect(f.resumable.status(context,actor,f.input)).rejects.toMatchObject({code:"NOT_FOUND"});
  } finally {
   await admin.query("UPDATE app.membership SET revoked_at=NULL WHERE id=$1",[MEMBER]);
  }
 });
 it("persists interruption, rejects pending proof, resumes and finalizes one server-verified original", async () => {
  const f = await transfer();
  expect(f.begun.upload).not.toHaveProperty("uploadUrl");
  const first = { ...f.input, offset: 0, bytes: f.bytes.subarray(0,20) };
  await Promise.all([f.resumable.append(context,actor,first),f.resumable.append(context,actor,first)]);
  await expect(service.linkAndAssertProof(context,{id:randomUUID(),evidenceId:f.input.uploadId,jobId:JOB,scopeItemId:f.scope,requiredEvidenceType:"site_photo"})).rejects.toBeInstanceOf(EvidenceError);
  const complete = { ...f.input, commandId:randomUUID(), evidenceType:"site_photo" };
  const stageProof = new ProofCommandService(runtime,f.resumable.storageForProof(context,actor,f.input));
  const proofCommand = {version:"proof.complete.v1",commandId:randomUUID(),actorMembershipId:MEMBER,
   jobId:JOB,scopeItemId:f.scope,stage:"completion",evidenceId:f.input.uploadId,requiredEvidenceType:"site_photo",decisionId:null};
  await expect(stageProof.complete(context,proofCommand)).rejects.toMatchObject({code:"PROOF_NOT_FINAL"});
  await expect(f.resumable.finalize(context,actor,complete)).rejects.toMatchObject({code:"INCOMPLETE"});
  const resumed = new f.ResumableEvidenceService(runtime,true);
  expect(await resumed.status(context,actor,f.input)).toMatchObject({nextOffset:20,state:"pending"});
  await resumed.append(context,actor,{...f.input,offset:20,bytes:f.bytes.subarray(20)});
  const [a,b]=await Promise.all([resumed.finalize(context,actor,complete),resumed.finalize(context,actor,complete)]);
  expect(a).toEqual(b);expect(a.sha256.trim()).toBe(hash(f.bytes));
  expect(a.object_version_id).toBe(`synthetic-${hash(f.bytes)}`);
  expect(a.device_captured_at).toEqual(new Date("2000-01-01"));
  expect(a.server_verified_at).toBeInstanceOf(Date);expect(a.server_received_at).not.toEqual(a.device_captured_at);
  await expect(service.linkAndAssertProof(context,{id:randomUUID(),evidenceId:f.input.uploadId,jobId:JOB,scopeItemId:f.scope,requiredEvidenceType:"site_photo"})).resolves.toHaveProperty("evidence_id",f.input.uploadId);
  await expect(resumed.finalize(context,actor,{...complete,evidenceType:"other"})).rejects.toMatchObject({code:"COMMAND_CONFLICT"});
  await expect(resumed.append(context,actor,first)).rejects.toMatchObject({code:"CONFLICT"});
  await expect(stageProof.complete(context,proofCommand)).resolves.toMatchObject({state:"complete"});
  const reversal={version:"proof.invalidate.v1",commandId:randomUUID(),actorMembershipId:MEMBER,evidenceId:f.input.uploadId,reasonCode:"object_revoked"};
  await stageProof.invalidate(context,reversal);await stageProof.invalidate(context,reversal);
  // Finalize replay cannot undo invalidation and authorize a new completion.
  await resumed.finalize(context,actor,complete);
  await expect(stageProof.complete(context,{...proofCommand,commandId:randomUUID()})).rejects.toMatchObject({code:"PROOF_NOT_FINAL"});
 });
 it("refuses tenant/job substitution and changed replay bytes; chunks enforce real RLS and grants",async()=>{
  const f=await transfer();
  await f.resumable.append(context,actor,{...f.input,offset:0,bytes:f.bytes});
  await expect(f.resumable.append(context,actor,{...f.input,offset:0,bytes:new Uint8Array([9])})).rejects.toMatchObject({code:"CONFLICT"});
  await expect(f.resumable.status(otherContext,actor,f.input)).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(f.resumable.status(context,actor,{...f.input,jobId:randomUUID()})).rejects.toMatchObject({code:"NOT_FOUND"});
  await withTenant(runtime,otherContext,async db=>{
   expect((await db.$client.query("SELECT * FROM app.synthetic_evidence_chunk")).rows).toEqual([]);
  });
  await expect(withTenant(runtime,otherContext,db=>db.$client.query("INSERT INTO app.synthetic_evidence_chunk VALUES($1,$2,0,$3)",[TENANT,f.input.uploadId,Buffer.from([1])]))).rejects.toMatchObject({code:"42501"});
  await expect(withTenant(runtime,context,db=>db.$client.query("UPDATE app.synthetic_evidence_chunk SET bytes=$1",[Buffer.from([1])]))).rejects.toMatchObject({code:"42501"});
  const catalog=(await admin.query("SELECT relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) owner FROM pg_class WHERE oid='app.synthetic_evidence_chunk'::regclass")).rows[0];
  expect(catalog).toEqual({relrowsecurity:true,relforcerowsecurity:true,owner:"jobguard_migration"});
 });
 it("rechecks revoked membership before exposing transfer state",async()=>{
  const f=await transfer(), revoked=randomUUID();
  await admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role,revoked_at) VALUES($1,$2,'76000000-0000-4000-8000-000000000001','75000000-0000-4000-8000-000000000001','owner',clock_timestamp())",[revoked,TENANT]);
  await expect(f.resumable.status(context,actor,{...f.input,actorMembershipId:revoked})).rejects.toMatchObject({code:"NOT_FOUND"});
 });
});

it("fixture WAV requires the current tenant's synthetic job at upload and finalization, even on replay",async()=>{
 const bytes=syntheticSpeechAudio(),input={id:randomUUID(),jobId:JOB,contentType:"audio/wav",syntheticAudioFixture:true,expectedSha256:hash(bytes),maximumBytes:46,expiresAt:new Date("2099-01-01")};
 const upload=await service.beginUpload(context,input);
 storage.put(upload.objectKey,"fixture-v1",bytes,"audio/wav");
 const final={uploadId:upload.id,objectVersionId:"fixture-v1",evidenceType:"synthetic_speech_audio"};
 const object=await service.finalize(context,final);
 expect(await service.finalize(context,final)).toEqual(object);
 await expect(service.beginUpload(otherContext,input)).rejects.toMatchObject({code:"EVIDENCE_NOT_AUTHORIZED"});
 await rolledBack(admin,async db=>{
  await db.query("SELECT set_config('app.tenant_id',$1,true)",[TENANT]);
  // Rollback-only negative control; never change a real job or relax a runtime grant.
  await db.query("ALTER TABLE app.job_commercial_track DISABLE TRIGGER USER");
  await db.query("UPDATE app.job_commercial_track SET environment='pilot_no_charge' WHERE tenant_id=$1 AND job_id=$2",[TENANT,JOB]);
  await db.query("ALTER TABLE app.job_commercial_track ENABLE TRIGGER USER");
  await db.query("SET LOCAL ROLE jobguard_runtime");
  // Retain the outer rollback transaction while the service exercises real runtime SQL/RLS.
  const pool={connect:async()=>({release(){},query:(sql:string,values?:unknown[])=>
   ["BEGIN","COMMIT","ROLLBACK"].includes(sql)?Promise.resolve({rows:[]}):db.query(sql,values)})} as unknown as Pool;
  const bound=new EvidenceService(pool,storage);
  await expect(bound.beginUpload(context,input)).rejects.toMatchObject({code:"EVIDENCE_NOT_AUTHORIZED"});
  await expect(bound.finalize(context,final)).rejects.toMatchObject({code:"EVIDENCE_NOT_AUTHORIZED"});
 });
 expect(await service.finalize(context,final)).toEqual(object);
});

// Native workspace and authentication cross the owning API adapter. The local
// store below is an in-memory interface double, with no SQLCipher or device claim.
describe("M3-5 native synthetic transfers on PostgreSQL", () => {
 let identityPool: Pool;
 let owner: Awaited<ReturnType<typeof signUp>>;
 const origin = "https://native-uploads.practice.invalid";
 const jobId = randomUUID();

 async function signUp() {
  const provider = new PersistedAuthProvider(new IdentityRepository(identityPool),
   "fictional-native-upload-identity-secret", undefined, "synthetic_demo", Date.now, () => "12345678");
  const email = `${randomUUID()}@practice.invalid`;
  await provider.requestCode({ email, purpose: "signup", ip: randomUUID() });
  const session = await provider.verifyCode(email, "signup", "12345678");
  const principal = (await provider.authenticate(session.sessionToken))!;
  const member = (await provider.memberships(principal))[0]!;
  return { identity: new IdentityApplication(provider, origin), member, credentials: { ...session, requestedTenantId: member.tenantId, origin } };
 }
 beforeAll(async () => {
  await admin.query("ALTER ROLE jobguard_identity LOGIN PASSWORD 'fictional-native-upload-identity'");
  identityPool = new Pool({ host: "127.0.0.1", port: admin.options.port, database: "postgres",
   user: "jobguard_identity", password: "fictional-native-upload-identity" });
  owner = await signUp();
  await importWatchdogFixtureJob(admin, owner.member.tenantId, jobId, "Fictional native capture job");
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 });
 afterAll(async () => { vi.unstubAllEnvs(); await closeTestPools(identityPool); });

 function paddedPng() {
  const png = generatePracticePng();
  const data = Buffer.from(`Comment\0${"Fictional photo. ".repeat(2500)}`, "ascii");
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write("tEXt", 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
 }
 async function fixture(bytes: Uint8Array, contentType = "image/png") {
  const { member, identity, credentials } = owner;
  const partition = { userId: member.identityUserId, tenantId: member.tenantId, membershipId: member.id,
   mobileSessionId: randomUUID(), deviceInstanceId: "fictional-native-upload" };
  const scopeItemId = randomUUID();
  await admin.query("INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES($3,$1,$2,'confirmed')", [member.tenantId, jobId, scopeItemId]);
  await admin.query("INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id,stage) VALUES($1,$2,$3,'in_progress')", [member.tenantId, jobId, scopeItemId]);
  let json = JSON.stringify({ version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 },
   notes: [], files: [], unsyncedWork: "none" });
  const inMemoryCipherStoreDouble = { encryption: "sqlcipher" as const, read: async () => json,
   write: async (value: string) => { json = value; }, close: async () => {} };
  const uploadId = randomUUID(), finalizeCommandId = randomUUID();
  const request = { version: "native-capture-upload.v1", uploadId, jobId };
  const capture = { version: request.version, environment: "synthetic_demo", jobId, scopeItemId,
   attachment: { id: uploadId, base64: Buffer.from(bytes).toString("base64") }, contentType, capturedAtMs: 0,
   expiresAtMs: Date.now() + 48 * 60 * 60 * 1000, finalizeCommandId };
  const connect = () => {
   const app = new NativeCaptureUploadApplication(runtime, identity, true);
   return (raw: unknown) => app.transfer(credentials, raw);
  };
  const auth = { assertCurrent: async () => { await identity.context(credentials); } };
  const reopen = (transfer = connect()) => {
   const doc = new WorkspaceDocument(inMemoryCipherStoreDouble, partition);
   return { driver: new NativeCaptureUpload(doc, auth, { transfer }, async data => hash(data)),
    captures: new NativeCaptures(doc, auth, { sha256: async text => hash(Buffer.from(text)) }) };
  };
  const checkProof = async () => {
   const authenticatedContext = await identity.context(credentials);
   const actor = { membershipId: member.id, identityUserId: member.identityUserId };
   const proofStorage = new ResumableEvidenceService(runtime, true).storageForProof(authenticatedContext, actor,
    { ...request, version: "resumable-evidence.v1", actorMembershipId: member.id });
   return new ProofCommandService(runtime, proofStorage).complete(authenticatedContext, {
    version: "proof.complete.v1", commandId: randomUUID(), actorMembershipId: member.id, jobId, scopeItemId,
    stage: "completion", evidenceId: uploadId, requiredEvidenceType: "site_photo", decisionId: null,
   });
  };
  return { capture, request, uploadId, finalizeCommandId, connect, reopen, checkProof, inMemoryCipherStoreDouble,
   saved: () => JSON.parse(json) };
 }

 it("resumes a committed chunk and replays a lost finalization across fresh application objects", async () => {
  const bytes = paddedPng(), f = await fixture(bytes);
  const firstTransport = f.connect();
  const first = f.reopen(vi.fn(async raw => {
   const reply = await firstTransport(raw);
   if ((raw as { action: string }).action === "append") throw new Error("fictional dropped chunk reply");
   return reply;
  }));
  await first.driver.keep(f.capture);
  await first.driver.keep(f.capture);
  expect((await first.captures.views())[0]).toMatchObject({ status: "local_only", isServerProof: false });
  expect((await first.driver.transfer(f.uploadId))[0]).toMatchObject({ status: "uploading", nextOffset: 0, isServerProof: false });
  const started = f.saved().captures[0].upload;
  expect(started.serverExpiresAtMs).toBeLessThan(started.requestedExpiresAtMs);
  await expect(f.checkProof()).rejects.toMatchObject({ code: "PROOF_NOT_FINAL" });

  const secondTransport = f.connect();
  const second = vi.fn(async (raw: unknown) => {
   const reply = await secondTransport(raw);
   if ((raw as { action: string }).action === "finalize") throw new Error("fictional dropped finalize reply");
   return reply;
  });
  expect((await f.reopen(second).driver.transfer(f.uploadId))[0]).toMatchObject({ status: "uploading", nextOffset: bytes.length });
  expect(second.mock.calls.map(([raw]) => raw)).toMatchObject([
   { ...f.request, action: "status" }, { ...f.request, action: "append", offset: 32_768 },
   { ...f.request, action: "finalize", commandId: f.finalizeCommandId },
  ]);
  const replayTransport = f.connect(), replay = vi.fn(replayTransport);
  const recovered = f.reopen(replay);
  expect((await recovered.driver.transfer(f.uploadId))[0]).toMatchObject({ status: "verified", isServerProof: true,
   jobId, scopeItemId: f.capture.scopeItemId });
  expect(replay.mock.calls.map(([raw]) => raw)).toEqual([
   { ...f.request, action: "status" }, { ...f.request, action: "finalize", commandId: f.finalizeCommandId },
  ]);
  expect(f.saved()).toMatchObject({ files: [f.capture.attachment], unsyncedWork: "present", captures: [{
   item: { status: "verified", serverVerification: { evidenceId: f.uploadId, objectVersionId: `synthetic-${hash(bytes)}`, sha256: hash(bytes), byteLength: bytes.length } },
   upload: { ...started, nextOffset: bytes.length },
  }] });
  const result = await admin.query(`SELECT e.id, e.job_id, e.scope_item_id, e.object_version_id, e.sha256,
   e.device_captured_at, e.server_verified_at, u.expires_at FROM app.evidence_object e
   JOIN app.evidence_upload u ON (u.tenant_id,u.id)=(e.tenant_id,e.upload_id) WHERE e.upload_id=$1`, [f.uploadId]);
  expect(result.rows).toEqual([expect.objectContaining({ id: f.uploadId, job_id: jobId, scope_item_id: f.capture.scopeItemId,
   sha256: hash(bytes), object_version_id: `synthetic-${hash(bytes)}`, device_captured_at: new Date(0),
   server_verified_at: expect.any(Date), expires_at: new Date(started.serverExpiresAtMs) })]);
  await expect(f.checkProof()).resolves.toMatchObject({ state: "complete" });
 });

 it("preserves changed local bytes as a conflict without sending them", async () => {
  const bytes = paddedPng(), f = await fixture(bytes), send = f.connect();
  const initial = f.reopen(async raw => {
   const reply = await send(raw);
   if ((raw as { action: string }).action === "append") throw new Error("fictional dropped chunk reply");
   return reply;
  });
  await initial.driver.keep(f.capture);
  await initial.driver.transfer(f.uploadId);
  const saved = f.saved();
  bytes[24] = bytes[24]! ^ 1;
  saved.files[0].base64 = bytes.toString("base64");
  await f.inMemoryCipherStoreDouble.write(JSON.stringify(saved));
  const transport = vi.fn(f.connect());
  expect((await f.reopen(transport).driver.transfer(f.uploadId))[0]).toMatchObject({ status: "conflict", isServerProof: false });
  expect(transport).not.toHaveBeenCalled();
  expect(f.saved()).toMatchObject({ files: saved.files, unsyncedWork: "present" });
  await expect(f.checkProof()).rejects.toMatchObject({ code: "PROOF_NOT_FINAL" });
 });

 it("recovers a lost begin acknowledgement without minting another identity", async () => {
  const f = await fixture(generatePracticePng()), send = f.connect();
  const first = f.reopen(async raw => {
   await send(raw);
   throw new Error("fictional dropped begin reply");
  });
  await first.driver.keep(f.capture);
  expect((await first.driver.transfer(f.uploadId))[0]).toMatchObject({ status: "uploading", nextOffset: 0 });
  const expiry = (await admin.query("SELECT expires_at FROM app.evidence_upload WHERE id=$1", [f.uploadId])).rows[0].expires_at;
  expect((await f.reopen().driver.transfer(f.uploadId))[0]).toMatchObject({ status: "verified" });
  expect(f.saved().captures[0].upload.serverExpiresAtMs).toBe(expiry.getTime());
 });

 it("keeps rejected bytes and leaves valid WAV processing queued", async () => {
  const bad = await fixture(Buffer.from("Fictional malformed PNG")), rejected = bad.reopen();
  await rejected.driver.keep(bad.capture);
  expect((await rejected.driver.transfer(bad.uploadId))[0]).toMatchObject({ status: "rejected", isServerProof: false });
  expect(await bad.connect()({ ...bad.request, action: "status" })).toMatchObject({ status: { state: "rejected" } });
  expect(bad.saved()).toMatchObject({ files: [bad.capture.attachment], unsyncedWork: "present" });
  await expect(bad.checkProof()).rejects.toMatchObject({ code: "PROOF_NOT_FINAL" });
  const wav = await fixture(syntheticSpeechAudio(), "audio/wav"), voice = wav.reopen();
  await voice.driver.keep(wav.capture);
  expect((await voice.driver.transfer(wav.uploadId))[0]).toMatchObject({ kind: "voice", status: "verified" });
  expect((await admin.query("SELECT evidence_type,content_type FROM app.evidence_object WHERE id=$1", [wav.uploadId])).rows)
   .toEqual([{ evidence_type: "site_voice", content_type: "audio/wav" }]);
  await expect(wav.checkProof()).rejects.toMatchObject({ code: "PROOF_NOT_FINAL" });
 });

 // F5 B2B: an encrypted on-device photo goes through the SAME resumable-evidence.v1 route to a live practice job.
 // Synthetic adapters only (memory files, memory key store, WebCrypto); the device camera stays held.
 async function encryptedRig() {
  const { member, identity, credentials } = owner;
  const partition = { userId: member.identityUserId, tenantId: member.tenantId, membershipId: member.id,
   mobileSessionId: randomUUID(), deviceInstanceId: "fictional-encrypted-upload" };
  const scopeItemId = randomUUID();
  await admin.query("INSERT INTO app.scope_identity(id,tenant_id,job_id,state) VALUES($3,$1,$2,'confirmed')", [member.tenantId, jobId, scopeItemId]);
  await admin.query("INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id,stage) VALUES($1,$2,$3,'in_progress')", [member.tenantId, jobId, scopeItemId]);
  let json = JSON.stringify({ version: "mobile-cache.v1", metadata: { version: "mobile-local-metadata.v1", partition, localSchemaVersion: 1 },
   notes: [], files: [], unsyncedWork: "none" });
  const store = { encryption: "sqlcipher" as const, read: async () => json, write: async (value: string) => { json = value; }, close: async () => {} };
  const disk = new Map<string, Uint8Array>(), keys = new Map<string, string>(), events: string[] = [];
  const files: MediaFilePort = {
   write: async (path, bytes) => { disk.set(path, bytes.slice()); },
   read: async path => { const value = disk.get(path); if (!value) throw new Error("missing"); return value.slice(); },
   remove: async path => { events.push(`remove:${JSON.parse(json).media?.[0]?.state}`); disk.delete(path); },
   list: async prefix => [...disk.keys()].filter(path => path.startsWith(prefix)),
  };
  const vault = { get: async (k: string) => keys.get(k) ?? null, set: async (k: string, v: string) => { keys.set(k, v); },
   remove: async (k: string) => { keys.delete(k); } };
  const lease = new OfflineCaptureLease(() => 0);
  lease.confirmSignIn(Date.now());
  const auth = { assertCurrent: async () => { await identity.context(credentials); } };
  // V2-B2C: a run after a kill passes its own lease (nothing in memory survives a kill, the sign-in check included).
  const open = (transfer: (raw: unknown) => Promise<unknown>, runLease = lease) => {
   const doc = new WorkspaceDocument(store, partition);
   const media = new EncryptedMediaStore(doc, vault, files, webCryptoMediaCipher(globalThis.crypto.subtle, a => globalThis.crypto.getRandomValues(a)),
    runLease, () => randomUUID(), async bytes => hash(bytes));
   return { media, driver: new NativeCaptureUpload(doc, auth, { transfer }, async bytes => hash(bytes), media),
    captures: new NativeCaptures(doc, auth, { sha256: async text => hash(Buffer.from(text)) }) };
  };
  const connect = () => { const app = new NativeCaptureUploadApplication(runtime, identity, true); return (raw: unknown) => app.transfer(credentials, raw); };
  // A synthetic JPEG: the server checks the start and end markers and the exact SHA-256.
  const jpeg = (length: number, fill: number) => { const bytes = Buffer.alloc(length, fill); bytes[0] = 0xff; bytes[1] = 0xd8; bytes[length - 2] = 0xff; bytes[length - 1] = 0xd9; return new Uint8Array(bytes); };
  const shoot = (media: EncryptedMediaStore, bytes: Uint8Array) => media.capture({ version: "encrypted-photo-capture.v1", environment: "synthetic_demo",
   jobId, sessionId: partition.mobileSessionId, contentType: "image/jpeg", scopeItemId, requestedExpiresAtMs: Date.now() + 48 * 60 * 60 * 1000,
   deviceCapturedAtMs: 0, bytes });
  return { scopeItemId, disk, keys, events, open, connect, jpeg, shoot, saved: () => JSON.parse(json),
   edit: (change: (data: any) => unknown) => { json = JSON.stringify(change(JSON.parse(json))); } }; // eslint-disable-line @typescript-eslint/no-explicit-any
 }

 // V2-B2C (Q102): the app is killed mid-upload. Only the device's encrypted store (SQLCipher row, encrypted chunk files,
 // key store) survives; a fresh run builds new adapters on it alone and resumes against the real resumable-evidence.v1 route.
 const killedMidUpload = async (r: Awaited<ReturnType<typeof encryptedRig>>, bytes: Uint8Array, killAtAppend: number) => {
  const send = r.connect();
  let appends = 0;
  const killed = r.open(async raw => (raw as { action: string }).action === "append" && ++appends === killAtAppend
   ? new Promise<never>(() => undefined) // the process is gone: this call never returns
   : send(raw));
  const { mediaId } = await r.shoot(killed.media, bytes);
  void killed.driver.transfer(mediaId);
  const committed = (killAtAppend - 1) * 32_768;
  await vi.waitFor(async () => expect(await send({ version: "native-capture-upload.v1", uploadId: mediaId, jobId, action: "status" }))
   .toMatchObject({ status: { state: "pending", nextOffset: committed } }), { timeout: 60_000, interval: 100 });
  expect(r.saved().captures[0].item).toMatchObject({ uploadId: mediaId, status: "uploading" });
  expect(r.saved().media[0]).toMatchObject({ state: "stored", mediaId });
  return { mediaId, committed };
 };
 // The evidence route's durable record of a finalization is its stored command result (one per confirmed object).
 const finalizeRecords = async (tenantId: string, evidenceId: string) => (await admin.query<{ n: number }>(
  "SELECT count(*)::int n FROM app.watchdog_command_result WHERE tenant_id=$1 AND result->>'evidenceId'=$2", [tenantId, evidenceId])).rows[0]!.n;

 it("V2-B2C: killed mid-upload, a fresh run resumes from the server's offset and confirms one object; another firm can't resume it", async () => {
  const r = await encryptedRig(), bytes = r.jpeg(10 * 32_768, 0x2c);
  const { mediaId, committed } = await killedMidUpload(r, bytes, 4);
  // Another firm can't see or move the session, and nothing changes for it.
  const other = await signUp(), foreign = new NativeCaptureUploadApplication(runtime, other.identity, true);
  const access = { version: "native-capture-upload.v1", uploadId: mediaId, jobId };
  for (const action of [{ action: "status" }, { action: "append", offset: committed, bytes: bytes.slice(committed, committed + 32_768) },
   { action: "finalize", commandId: r.saved().captures[0].upload.finalizeCommandId }])
   await expect(foreign.transfer(other.credentials, { ...access, ...action })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // The fresh run has no sign-in check yet, so nothing is sent until it has one (decision 4).
  const runLease = new OfflineCaptureLease(() => 0), resume = vi.fn(r.connect());
  await expect(r.open(resume, runLease).driver.transfer(mediaId)).rejects.toMatchObject({ code: "SIGN_IN_CHECK_REQUIRED" });
  expect(resume).not.toHaveBeenCalled();
  runLease.confirmSignIn(Date.now());
  const rows = await r.open(resume, runLease).driver.transfer(mediaId);
  expect(rows[0]).toMatchObject({ uploadId: mediaId, status: "verified", isServerProof: true, jobId, scopeItemId: r.scopeItemId });
  const calls = resume.mock.calls.map(([raw]) => raw as { action: string; offset?: number });
  expect(calls[0]).toMatchObject({ action: "status", uploadId: mediaId });
  expect(calls.some(call => call.action === "begin")).toBe(false);
  const sent = calls.filter(call => call.action === "append");
  expect(sent[0]!.offset).toBe(committed); // bytes before the server's confirmed offset are never sent again
  expect(sent.map(call => call.offset)).toEqual([3, 4, 5, 6, 7, 8, 9].map(i => i * 32_768));
  const evidence = await admin.query("SELECT id, job_id, sha256, byte_length FROM app.evidence_object WHERE tenant_id=$1 AND job_id=$2 AND sha256=$3",
   [owner.member.tenantId, jobId, hash(bytes)]);
  expect(evidence.rows).toEqual([{ id: mediaId, job_id: jobId, sha256: hash(bytes), byte_length: String(bytes.length) }]);
  expect(await finalizeRecords(owner.member.tenantId, mediaId)).toBe(1);
  expect(r.saved().media[0]).toMatchObject({ state: "verified_receipt", mediaId, serverVerification: { evidenceId: mediaId } });
  expect(r.disk.size).toBe(0);
  expect(r.keys.size).toBe(0);
  const otherContext = await other.identity.context(other.credentials);
  await withTenant(runtime, otherContext, async db => {
   expect((await db.$client.query("SELECT 1 FROM app.evidence_object WHERE upload_id=$1", [mediaId])).rows).toEqual([]);
   expect((await db.$client.query("SELECT 1 FROM app.audit_event WHERE subject_ref=$1 OR payload::text LIKE '%' || $1 || '%'", [mediaId])).rows).toEqual([]);
  });
 }, 180_000);

 it("V2-B2C: a session the server expired while the app was dead restarts once for the same item and gives one object", async () => {
  const r = await encryptedRig(), bytes = r.jpeg(4 * 32_768, 0x4d);
  const { mediaId } = await killedMidUpload(r, bytes, 2);
  // While the app is dead the session's expiry passes: the server row and the phone's copy of the expiry the server gave
  // at begin both move back by the same amount (the test can't move the server's clock forward instead).
  const shift = (await admin.query<{ ms: string }>(`UPDATE app.evidence_upload SET expires_at=clock_timestamp() - interval '1 second'
   WHERE id=$1 RETURNING (extract(epoch FROM expires_at) * 1000)::bigint::text ms`, [mediaId])).rows[0]!.ms;
  r.edit(data => { data.captures[0].upload.serverExpiresAtMs = Number(shift); return data; });
  const resume = vi.fn(r.connect());
  const rows = await r.open(resume).driver.transfer(mediaId);
  expect(rows[0]).toMatchObject({ uploadId: mediaId, status: "verified", isServerProof: true });
  const calls = resume.mock.calls.map(([raw]) => raw as { action: string; uploadId: string; offset?: number });
  const restarted = calls.find(call => call.action === "begin")!.uploadId;
  expect(restarted).not.toBe(mediaId);
  expect(calls.map(call => [call.action, call.uploadId === mediaId ? "expired" : "restarted"])).toEqual([["status", "expired"],
   ["begin", "restarted"], ["status", "restarted"], ...[0, 1, 2, 3].map(() => ["append", "restarted"]), ["finalize", "restarted"]]);
  expect(calls.find(call => call.action === "append")!.offset).toBe(0);
  const evidence = await admin.query("SELECT id FROM app.evidence_object WHERE tenant_id=$1 AND sha256=$2", [owner.member.tenantId, hash(bytes)]);
  expect(evidence.rows).toEqual([{ id: restarted }]);
  expect((await admin.query("SELECT state FROM app.evidence_upload WHERE id=$1", [mediaId])).rows).toEqual([{ state: "pending" }]);
  expect(await finalizeRecords(owner.member.tenantId, restarted)).toBe(1);
  expect(await finalizeRecords(owner.member.tenantId, mediaId)).toBe(0);
  expect(r.saved().captures[0].item).toMatchObject({ uploadId: mediaId, serverUploadId: restarted, status: "verified" });
  expect(r.saved().media[0]).toMatchObject({ state: "verified_receipt", mediaId, serverVerification: { evidenceId: restarted, sha256: hash(bytes) } });
  expect(r.disk.size).toBe(0);
 }, 180_000);

 it("F5 B2B: a 20 MiB encrypted photo resumes after an interruption and verifies once; the camera stays held", async () => {
  const r = await encryptedRig(), bytes = r.jpeg(MEDIA_MAX_BYTES, 0x5a);
  const firstTransport = r.connect();
  let appends = 0;
  const first = r.open(async raw => {
   const reply = await firstTransport(raw);
   // The fourth chunk commits on the server but its reply is lost, as if the phone lost signal.
   if ((raw as { action: string }).action === "append" && ++appends === 4) throw new Error("fictional dropped chunk reply");
   return reply;
  });
  for (const permission of ["granted", "denied", "unavailable"] as const)
   expect(first.captures.media("photo", permission)).toMatchObject({ state: "held", realExternalActions: 0 });
  expect(first.captures.media("photo", "granted").reason).toBe("D08_ENCRYPTED_MEDIA_REQUIRED");
  const { mediaId } = await r.shoot(first.media, bytes);
  expect((await first.driver.transfer(mediaId))[0]).toMatchObject({ status: "uploading", isServerProof: false, nextOffset: 3 * 32_768 });
  expect(r.saved().media[0]).toMatchObject({ state: "stored", mediaId });
  expect((await admin.query("SELECT count(*)::int n FROM app.evidence_object WHERE upload_id=$1", [mediaId])).rows[0].n).toBe(0);

  const resumeTransport = r.connect(), resume = vi.fn(resumeTransport);
  const rows = await r.open(resume).driver.transfer(mediaId);
  expect(rows[0]).toMatchObject({ status: "verified", isServerProof: true, jobId, scopeItemId: r.scopeItemId, byteLength: MEDIA_MAX_BYTES });
  const calls = resume.mock.calls.map(([raw]) => raw as { action: string; offset?: number; bytes?: Uint8Array });
  expect(calls[0]).toMatchObject({ action: "status" });
  const sent = calls.filter(call => call.action === "append");
  // Resume starts after the committed fourth chunk: nothing is sent twice and every chunk stays within the inline limit.
  expect(sent[0]!.offset).toBe(4 * 32_768);
  expect(sent.every((call, i) => call.offset === 4 * 32_768 + i * 32_768 && call.bytes!.length <= 32_768)).toBe(true);
  expect(calls.at(-1)).toMatchObject({ action: "finalize" });
  const chunks = await admin.query("SELECT count(*)::int n, sum(octet_length(bytes))::int total FROM app.synthetic_evidence_chunk WHERE upload_id=$1", [mediaId]);
  expect(chunks.rows[0]).toEqual({ n: MEDIA_MAX_BYTES / 32_768, total: MEDIA_MAX_BYTES });
  const evidence = await admin.query("SELECT job_id, scope_item_id, evidence_type, content_type, sha256, byte_length FROM app.evidence_object WHERE upload_id=$1", [mediaId]);
  expect(evidence.rows).toEqual([{ job_id: jobId, scope_item_id: r.scopeItemId, evidence_type: "site_photo", content_type: "image/jpeg",
   sha256: hash(bytes), byte_length: String(MEDIA_MAX_BYTES) }]);
  // The receipt was durable before the first byte or key was deleted, and afterwards nothing of the photo is left on the phone.
  expect(r.events.length).toBeGreaterThan(0);
  expect(r.events.every(event => event === "remove:verified_receipt")).toBe(true);
  expect(r.saved().media[0]).toMatchObject({ state: "verified_receipt", mediaId, serverVerification: { evidenceId: mediaId, sha256: hash(bytes), byteLength: MEDIA_MAX_BYTES } });
  expect(r.disk.size).toBe(0);
  expect(r.keys.size).toBe(0);
  // A later run sends nothing and makes no second evidence row.
  const replay = vi.fn(r.connect());
  expect((await r.open(replay).driver.transfer(mediaId))[0]).toMatchObject({ status: "verified" });
  expect(replay).not.toHaveBeenCalled();
  expect((await admin.query("SELECT count(*)::int n FROM app.evidence_object WHERE upload_id=$1", [mediaId])).rows[0].n).toBe(1);
  // Another firm cannot reach the upload through the route, nor see its upload, chunk or evidence rows.
  const other = await signUp();
  await expect(new NativeCaptureUploadApplication(runtime, other.identity, true).transfer(other.credentials,
   { version: "native-capture-upload.v1", uploadId: mediaId, jobId, action: "status" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const otherContext = await other.identity.context(other.credentials);
  await withTenant(runtime, otherContext, async db => {
   for (const table of ["evidence_upload", "evidence_object"])
    expect((await db.$client.query(`SELECT 1 FROM app.${table} WHERE ${table === "evidence_upload" ? "id" : "upload_id"}=$1`, [mediaId])).rows).toEqual([]);
   expect((await db.$client.query("SELECT 1 FROM app.synthetic_evidence_chunk WHERE upload_id=$1", [mediaId])).rows).toEqual([]);
  });
 }, 180_000);

 it("F5 B2B: a partly sent encrypted photo stays pending on the phone with its bytes and key", async () => {
  const r = await encryptedRig(), send = r.connect();
  const rig = r.open(async raw => {
   if ((raw as { action: string; offset?: number }).action === "append" && (raw as { offset: number }).offset > 0) throw new Error("fictional signal lost");
   return send(raw);
  });
  const { mediaId } = await r.shoot(rig.media, r.jpeg(300_000, 0x33));
  expect((await rig.driver.transfer(mediaId))[0]).toMatchObject({ status: "uploading", isServerProof: false, nextOffset: 32_768 });
  expect(r.saved()).toMatchObject({ unsyncedWork: "present", media: [{ state: "stored", mediaId }] });
  expect(r.disk.size).toBe(2);
  expect(r.keys.size).toBe(1);
  expect(await send({ version: "native-capture-upload.v1", uploadId: mediaId, jobId, action: "status" }))
   .toMatchObject({ status: { state: "pending", nextOffset: 32_768 } });
  expect((await admin.query("SELECT count(*)::int n FROM app.evidence_object WHERE upload_id=$1", [mediaId])).rows[0].n).toBe(0);
  await rig.media.cleanup();
  expect(r.disk.size).toBe(2);
  expect(r.keys.size).toBe(1);
  // Only a photo gets the larger limit: audio keeps the inline limit and no upload may pass 20 MiB.
  const begin = { version: "native-capture-upload.v1", jobId, action: "begin", scopeItemId: null, capturedAtMs: 0,
   clientSha256: "0".repeat(64), expiresAtMs: Date.now() + 60_000 };
  await expect(send({ ...begin, uploadId: randomUUID(), byteLength: 98_305, contentType: "audio/wav" })).rejects.toThrow();
  await expect(send({ ...begin, uploadId: randomUUID(), byteLength: MEDIA_MAX_BYTES + 1, contentType: "image/jpeg" })).rejects.toThrow();
  await expect(send({ ...begin, uploadId: randomUUID(), byteLength: 98_305, contentType: "image/png" })).rejects.toThrow();
 });

 it("refuses disabled, spoofed, foreign and revoked requests at the authenticated seam", async () => {
  const f = await fixture(generatePracticePng());
  const { identity, credentials } = owner;
  const app = new NativeCaptureUploadApplication(runtime, identity, true);
  const status = { ...f.request, action: "status" };
  await expect(new NativeCaptureUploadApplication(runtime, identity).transfer(credentials, status)).rejects.toMatchObject({ code: "DISABLED" });
  await expect(app.transfer(credentials, { ...status, actorMembershipId: randomUUID() })).rejects.toThrow();
  await expect(app.transfer({ ...credentials, csrfToken: "x".repeat(32) }, status)).rejects.toMatchObject({ code: "ORIGIN_FORBIDDEN" });
  const other = await signUp();
  await expect(app.transfer(other.credentials, status)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const native = f.reopen();
  await native.driver.keep(f.capture);
  await native.driver.transfer(f.uploadId);
  await admin.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=$1",
   [identity.provider.digest(`session:${credentials.sessionToken}`)]);
  await expect(app.transfer(credentials, status)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
 });
});

it("F5 B2B pre-review P1: a PNG that inflates past the cap is refused, not decompressed", async () => {
 const chunk = (type: string, data: Buffer) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4); return out; };
 const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
 const png = (inflated: number) => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(Buffer.alloc(inflated))), chunk("IEND", Buffer.alloc(0))]);
 expect(await hasCompleteImage(png(1024), "image/png")).toBe(true);
 expect(await hasCompleteImage(png(65 * 1024 * 1024), "image/png")).toBe(false);
});
