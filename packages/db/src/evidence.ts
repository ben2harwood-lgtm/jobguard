import { requirePilotCommandOwner } from "./pilot-command-owner.js";
import { requirePilotBaselineScope } from "./pilot-job-repository.js";
import { lockJobProofAuthority } from "./job-proof-statement.js";
import { rethrowJobWorkState, checkPostLockSourceLifecycle, refuseLockedNewSource } from "./job-work-state-sources.js";
import { claimCommandIdentity, commandIdFor, findStoredResult, readCommandIdentity, requestHashFor, requireLiveJob, storeCommandResult } from "./watchdog.js";
import { randomUUID } from "node:crypto";
import { inflateSync } from "node:zlib";
import type { Pool } from "pg";
import { z } from "zod";
import { syntheticSpeechAudio } from "@jobguard/core";
import { S3PrivateVersionedStorage, sha256, type PrivateVersionedStorage, type StoredObject } from "@jobguard/storage";
import { withTenant, type VerifiedTenantContext, type TenantTransaction } from "./tenant-context.js";

const UUID = z.guid({ error: "Invalid uuid" });
const HASH = z.string().regex(/^[0-9a-f]{64}$/u);
export const beginEvidenceUploadSchema = z.object({
  id: UUID.optional(), jobId: UUID, scopeItemId: UUID.nullable().prefault(null), expectedSha256: HASH,
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]), maximumBytes: z.number().int().positive().max(25_000_000),
  retentionClass: z.enum(["transient_upload", "standard_evidence"]).prefault("transient_upload"),
  deviceCapturedAt: z.coerce.date().nullable().prefault(null), expiresAt: z.coerce.date(),
});
export const syntheticMediaUploadSchema = beginEvidenceUploadSchema.extend({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp", "audio/wav"]),
  syntheticAudioFixture: z.literal(true).optional(),
});
export const finalizeEvidenceSchema = z.object({ commandId: UUID.optional(), uploadId: UUID, objectVersionId: z.string().min(1).max(1024),
  evidenceType: z.string().min(1).max(40) });
export const evidenceAccessSchema = z.object({ evidenceId: UUID, jobId: UUID, scopeItemId: UUID.nullable(), expiresInSeconds: z.number().int().min(1).max(900).prefault(300) });
export type EvidenceUpload = z.infer<typeof syntheticMediaUploadSchema> & { id: string; objectKey: string; serverReceivedAt: Date };

/** A storage adapter throws this when the caller's authority (not the object) is gone. Finalization then fails without
 * rejecting the upload, so it can be retried when authority is restored. */
export class StorageAccessRefusedError extends Error {
  constructor() { super("STORAGE_ACCESS_REFUSED"); this.name = "StorageAccessRefusedError"; }
}
export class EvidenceError extends Error {
  constructor(readonly code: "UPLOAD_NOT_FOUND"|"UPLOAD_EXPIRED"|"OBJECT_INVALID"|"EVIDENCE_NOT_AUTHORIZED"|"COMMAND_CONFLICT", message: string = code) {
    super(message); this.name = "EvidenceError";
  }
}

/** Rejects signatures/header-only files and structurally corrupt synthetic images. */
export function hasCompleteImage(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === "image/png") {
    const b=Buffer.from(bytes); if(b.length<57||!b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return false;
    let offset=8,ihdr=false,iend=false;const compressed:Buffer[]=[];
    try{while(offset+12<=b.length){const length=b.readUInt32BE(offset);const type=b.toString("ascii",offset+4,offset+8);const end=offset+12+length;if(end>b.length)return false;const data=b.subarray(offset+8,offset+8+length);if(type==="IHDR")ihdr=length===13&&data.readUInt32BE(0)>0&&data.readUInt32BE(4)>0;if(type==="IDAT")compressed.push(data);if(type==="IEND"){iend=length===0&&end===b.length;break;}offset=end;}if(!ihdr||!iend||!compressed.length)return false;inflateSync(Buffer.concat(compressed));return true;}catch{return false;}
  }
  if(contentType==="image/jpeg")return bytes.length>4&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes.at(-2)===0xff&&bytes.at(-1)===0xd9;
  if(contentType==="image/webp")return bytes.length>12&&Buffer.from(bytes).toString("ascii",0,4)==="RIFF"&&Buffer.from(bytes).toString("ascii",8,12)==="WEBP";
  return false;
}

/** Narrow synthetic voice fixture format: canonical 16-bit PCM WAV, no gateway call. */
export function hasCompletePcmWav(bytes: Uint8Array): boolean {
  const b = Buffer.from(bytes);
  if (b.length < 46 || b.toString("ascii",0,4)!=="RIFF" || b.toString("ascii",8,12)!=="WAVE" ||
    b.toString("ascii",12,16)!=="fmt " || b.toString("ascii",36,40)!=="data") return false;
  const channels = b.readUInt16LE(22), sampleRate = b.readUInt32LE(24);
  return b.readUInt32LE(4)===b.length-8 && b.readUInt32LE(16)===16 && b.readUInt16LE(20)===1 &&
    (channels===1 || channels===2) && sampleRate>=8000 && sampleRate<=48000 &&
    b.readUInt16LE(34)===16 && b.readUInt16LE(32)===channels*2 &&
    b.readUInt32LE(28)===sampleRate*channels*2 && b.readUInt32LE(40)===b.length-44 &&
    (b.length-44)%(channels*2)===0;
}

type UploadRow = { is_resumable?: boolean; starter_membership_id?: string | null; id:string; tenant_id:string; job_id:string; scope_item_id:string|null; object_key:string;
 expected_sha256:string; expected_content_type:string; maximum_bytes:string; retention_class:string; state:string;
 rejection_code:string|null; object_version_id:string|null; device_captured_at:Date|null; server_received_at:Date; server_verified_at:Date|null; expires_at:Date };

export function pilotEvidenceStorage(): PrivateVersionedStorage {
  const storage = new S3PrivateVersionedStorage({
    S3_ENDPOINT: process.env.S3_ENDPOINT!,
    S3_REGION: process.env.S3_REGION!,
    S3_BUCKET: process.env.S3_BUCKET!,
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID!,
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY!,
  });
  // The database verifies canonical tenant keys. The adapter adds the
  // deployment namespace only at the object-store boundary.
  const physicalKey = (key: string) => `pilot_no_charge/${key}`;
  return {
    createUploadUrl: input => storage.createUploadUrl({ ...input, key: physicalKey(input.key) }),
    createDownloadUrl: input => storage.createDownloadUrl({ ...input, key: physicalKey(input.key) }),
    async readExactVersion(key, versionId) {
      const object = await storage.readExactVersion(physicalKey(key), versionId);
      if (object.key !== physicalKey(key)) throw new EvidenceError("OBJECT_INVALID");
      return { ...object, key };
    },
    deleteExactVersion: (key, versionId) => storage.deleteExactVersion(physicalKey(key), versionId),
  };
}

export class EvidenceService {
  constructor(private readonly pool: Pool, private readonly storage: PrivateVersionedStorage,
    private readonly resumable = false, private readonly pilotJobId?: string,
    /** "extra": only a logged extra's own scope item (QW-1 photos), so the proof and photo flows cannot begin or finalize each other's uploads. */
    private readonly pilotScope: "baseline" | "extra" = "baseline") {}

  /** Completion proof: baseline scope items only. */
  static forPilot(pool: Pool, jobId: string) {
    return new EvidenceService(pool, pilotEvidenceStorage(), false, jobId);
  }

  private async requirePilotUpload(db: TenantTransaction, jobId: string, scopeItemId: string | null, tenantId: string) {
    if (!this.pilotJobId) return;
    if (this.pilotJobId !== jobId || !scopeItemId) throw new EvidenceError("UPLOAD_NOT_FOUND");
    await requirePilotCommandOwner(db);
    if (this.pilotScope === "baseline") return requirePilotBaselineScope(db, tenantId, jobId, scopeItemId);
    if (!(await db.$client.query("SELECT 1 FROM app.variation WHERE (tenant_id,job_id,scope_item_id)=($1,$2,$3) AND existing_scope_item_id IS NULL",
      [tenantId, jobId, scopeItemId])).rowCount) throw new EvidenceError("UPLOAD_NOT_FOUND");
  }

  private async finalizationTarget(db: TenantTransaction, tenantId: string, uploadId: string) {
    const keys = [tenantId, uploadId];
    type Target = { job_id: string; expected_content_type: string; scope_item_id?: string | null };
    // Historical upgrade fixtures also run ordinary uploads before the starter column exists.
    const ownership = this.resumable ? "is_resumable AND starter_membership_id=app.current_actor()"
      : "NOT coalesce((to_jsonb(evidence_upload)->>'is_resumable')::boolean,false)";
    const scope = this.pilotJobId ? ",scope_item_id" : "";
    const target = (await db.$client.query<Target>(
      `SELECT job_id,expected_content_type${scope} FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2 AND ${ownership}`, keys)).rows[0];
    if (!target) throw new EvidenceError("UPLOAD_NOT_FOUND");
    await this.requirePilotUpload(db, target.job_id, target.scope_item_id ?? null, tenantId);
    return target;
  }

  private async assertSyntheticMedia(db: TenantTransaction, jobId: string, audio = false) {
    if ((this.resumable || audio) && !(await db.$client.query(`SELECT 1 FROM app.job_commercial_track
      WHERE tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid AND job_id=$1 AND environment='synthetic_demo'`, [jobId])).rows[0])
      throw new EvidenceError("EVIDENCE_NOT_AUTHORIZED");
  }

  async beginUpload(context: VerifiedTenantContext, raw: unknown, persistOriginal?: (db: TenantTransaction, upload: { id: string; objectKey: string }, fresh: boolean) => Promise<void>): Promise<EvidenceUpload & { uploadUrl: string }> {
    const input = syntheticMediaUploadSchema.parse(raw); const id = input.id ?? randomUUID();
    // Resumable synthetic media keeps its existing WAV validation; the dark
    // speech intake accepts only the explicitly labelled generated fixture.
    if (!this.resumable && input.contentType === "audio/wav" && (!input.syntheticAudioFixture ||
        input.expectedSha256 !== sha256(syntheticSpeechAudio()) || input.maximumBytes !== 46)) {
      throw new EvidenceError("OBJECT_INVALID", "synthetic_audio_only");
    }
    const objectKey = `tenants/${context.tenantId}/uploads/${id}/original`;
    // The identity covers the request-owned fields, including the client's capture time. The expiry is generated by the server on every call, so an exact retry carries a different one and must not conflict: it is not part of the request.
    const request = { scopeItemId: input.scopeItemId, expectedSha256: input.expectedSha256, contentType: input.contentType, maximumBytes: input.maximumBytes, retentionClass: input.retentionClass, deviceCapturedAt: input.deviceCapturedAt?.toISOString() ?? null };
    const result = await withTenant(this.pool, context, async db => { await this.requirePilotUpload(db,input.jobId,input.scopeItemId,context.tenantId);await this.assertSyntheticMedia(db,input.jobId,input.contentType === "audio/wav");await checkPostLockSourceLifecycle(db,input.jobId);await requireLiveJob(db,input.jobId);await lockJobProofAuthority(db,input.jobId);
      const claim = await claimCommandIdentity(db,{tenantId:context.tenantId,commandId:id,jobId:input.jobId,kind:"evidence.begin_upload",requestHash:requestHashFor("evidence.begin_upload",input.jobId,request)});
      const inserted = await db.$client.query<UploadRow>(`INSERT INTO app.evidence_upload
      (id,tenant_id,job_id,scope_item_id,object_key,expected_sha256,expected_content_type,maximum_bytes,retention_class,device_captured_at,expires_at${this.resumable ? ",is_resumable,starter_membership_id" : ""})
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11${this.resumable ? ",true,app.current_actor()" : ""}) ON CONFLICT (tenant_id,id) DO UPDATE SET id=EXCLUDED.id
      ${this.resumable ? "WHERE evidence_upload.starter_membership_id=EXCLUDED.starter_membership_id" : ""}
      RETURNING *`, [id,context.tenantId,input.jobId,input.scopeItemId,objectKey,input.expectedSha256,input.contentType,input.maximumBytes,input.retentionClass,input.deviceCapturedAt,input.expiresAt]);
      const stored=inserted.rows[0];
      if (!stored || (stored.is_resumable ?? false) !== this.resumable || Boolean(stored.starter_membership_id) !== this.resumable) throw new EvidenceError("UPLOAD_NOT_FOUND");
      if(stored.job_id!==input.jobId || stored.scope_item_id!==input.scopeItemId || stored.expected_sha256.trim()!==input.expectedSha256 || stored.expected_content_type!==input.contentType || Number(stored.maximum_bytes)!==input.maximumBytes || stored.retention_class!==input.retentionClass || (stored.device_captured_at?.getTime() ?? null)!==(input.deviceCapturedAt?.getTime() ?? null))throw new EvidenceError("COMMAND_CONFLICT");
      if(persistOriginal) await persistOriginal(db,{id:stored.id,objectKey:stored.object_key},claim === "new"); return inserted; }).catch(rethrowJobWorkState);
    const row=result.rows[0]!;
    const uploadUrl=await this.storage.createUploadUrl({key:row.object_key,contentType:row.expected_content_type,expiresInSeconds:300});
    // Everything but the signed URL is read back from the persisted row, so a retry returns what was first stored (including the first expiry).
    return {id:row.id,jobId:row.job_id,scopeItemId:row.scope_item_id,expectedSha256:row.expected_sha256.trim(),contentType:row.expected_content_type as EvidenceUpload["contentType"],maximumBytes:Number(row.maximum_bytes),retentionClass:row.retention_class as EvidenceUpload["retentionClass"],deviceCapturedAt:row.device_captured_at,expiresAt:row.expires_at,objectKey:row.object_key,serverReceivedAt:row.server_received_at,uploadUrl};
  }

  /** `completing`, when given, runs last inside the transaction that completes a fresh command identity, including a new command
   * for an existing object, so whatever it writes commits with the command or not at all. It does not run on a true replay. */
  async finalize(context: VerifiedTenantContext, raw: unknown, completing?: (db: TenantTransaction) => Promise<void>) {
    const input=finalizeEvidenceSchema.parse(raw);
    const prepared=await withTenant(this.pool,context,async db=>{
      const target=await this.finalizationTarget(db,context.tenantId,input.uploadId); await this.assertSyntheticMedia(db,target.job_id,target.expected_content_type === "audio/wav");await checkPostLockSourceLifecycle(db,target.job_id);await requireLiveJob(db,target.job_id);await lockJobProofAuthority(db,target.job_id);
      const earlier=await this.replayFinalize(db,context.tenantId,target.job_id,input,false,completing);
      if(earlier) return {existing:earlier};
      const found=await db.$client.query<UploadRow>(`SELECT * FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[context.tenantId,input.uploadId]);
      const row=found.rows[0]; if(!row) throw new EvidenceError("UPLOAD_NOT_FOUND");
      if(row.expires_at.getTime()<=Date.now()) throw new EvidenceError("UPLOAD_EXPIRED");
      if(row.state==="rejected") throw new EvidenceError("OBJECT_INVALID",row.rejection_code ?? undefined);
      await db.$client.query(`UPDATE app.evidence_upload SET state='quarantined',object_version_id=$3 WHERE tenant_id=$1 AND id=$2`,[context.tenantId,input.uploadId,input.objectVersionId]);
      return {upload:row};
    }).catch(rethrowJobWorkState);
    if("existing" in prepared) return prepared.existing;
    let object:StoredObject;
    try { object=await this.storage.readExactVersion(prepared.upload.object_key,input.objectVersionId); }
    catch (error) { if (error instanceof StorageAccessRefusedError) throw error; await this.reject(context,input.uploadId,"missing_version",input.objectVersionId); throw new EvidenceError("OBJECT_INVALID","missing_version"); }
    const rejection=object.key!==prepared.upload.object_key||object.versionId!==input.objectVersionId ? "missing_version" : (object.byteLength!==object.bytes.byteLength||object.byteLength>Number(prepared.upload.maximum_bytes)) ? "size_exceeded" :
      object.contentType!==prepared.upload.expected_content_type ? "wrong_type" : sha256(object.bytes)!==prepared.upload.expected_sha256.trim() ? "wrong_hash" : object.contentType === "audio/wav"
      ? this.resumable
        ? (hasCompletePcmWav(object.bytes) ? null : "corrupt_image")
        : (object.byteLength !== 46 || object.bytes.length !== 46 || input.evidenceType !== "synthetic_speech_audio" || sha256(object.bytes) !== sha256(syntheticSpeechAudio()) ? "synthetic_audio_only" : null)
      : !hasCompleteImage(object.bytes,object.contentType)?"corrupt_image":null;
    if(rejection){await this.reject(context,input.uploadId,rejection,input.objectVersionId);throw new EvidenceError("OBJECT_INVALID",rejection);}
    return withTenant(this.pool,context,async db=>{
      const target=await this.finalizationTarget(db,context.tenantId,input.uploadId); await this.assertSyntheticMedia(db,target.job_id,target.expected_content_type === "audio/wav");await checkPostLockSourceLifecycle(db,target.job_id);await requireLiveJob(db,target.job_id);await lockJobProofAuthority(db,target.job_id);
      const earlier=await this.replayFinalize(db,context.tenantId,target.job_id,input,true,completing); if(earlier)return earlier;
      const locked=await db.$client.query<UploadRow>(`SELECT * FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[context.tenantId,input.uploadId]); const row=locked.rows[0];
      if(!row || row.state==="rejected" || row.object_version_id!==input.objectVersionId) throw new EvidenceError("OBJECT_INVALID");
      await db.$client.query(
        "SELECT app.verify_evidence_upload($1,$2,$3,$4,$5) verified",
        [context.tenantId,input.uploadId,input.objectVersionId,object.contentType,Buffer.from(object.bytes)]);
      const inserted=await db.$client.query(`INSERT INTO app.evidence_object (id,tenant_id,upload_id,job_id,scope_item_id,kind,evidence_type,object_key,object_version_id,sha256,byte_length,content_type,retention_class,device_captured_at,server_received_at,server_verified_at)
       SELECT $1,$2,$1,$3,$4,'original',$5,$6,$7,$8,$9,$10,'standard_evidence',u.device_captured_at,u.server_received_at,u.server_verified_at FROM app.evidence_upload u WHERE u.tenant_id=$2 AND u.id=$1 RETURNING *`,[input.uploadId,context.tenantId,row.job_id,row.scope_item_id,input.evidenceType,row.object_key,input.objectVersionId,sha256(object.bytes),object.byteLength,object.contentType]);
      // The command's identity and first result are stored with the object, atomically; a replay returns this immutable row.
      await storeCommandResult(db,{tenantId:context.tenantId,commandId:this.finalizeKey(row.job_id,input).commandId,result:{evidenceId:input.uploadId}});
      if(completing) await completing(db);
      // All business work (including the completion callback) is finished.
      // Drain deferred source audit/integrity before returning, so the audit
      // head is held and observable while this transaction is still open.
      await db.$client.query("SET CONSTRAINTS ALL IMMEDIATE");
      return inserted.rows[0];
    }).catch(rethrowJobWorkState);
  }

  private finalizeKey(jobId:string,input:z.infer<typeof finalizeEvidenceSchema>){const request={uploadId:input.uploadId,objectVersionId:input.objectVersionId,evidenceType:input.evidenceType};
    return {commandId:input.commandId ?? commandIdFor("evidence.finalize",jobId,request),requestHash:requestHashFor("evidence.finalize",jobId,request)};}

  /** The stored finalisation for this command id, or the object already registered for the upload. Either is validated against
   * the request: a different version or type, another upload or another job is a conflict, never a silent replay. The identity is
   * claimed only in the transaction that completes the command: the registering one (`claimForInsert`), or here when the object
   * already exists (a successful no-op, whose identity, first result and completion callback are atomic too).
   * Preparation defers the claim unless it completes an existing-object command. */
  private async replayFinalize(db:TenantTransaction,tenantId:string,jobId:string,input:z.infer<typeof finalizeEvidenceSchema>,claimForInsert:boolean,completing?:(db:TenantTransaction)=>Promise<void>):Promise<Record<string,unknown>|undefined>{
    await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`${tenantId}:${jobId}:watchdog-command`]);
    const key=this.finalizeKey(jobId,input),spec={tenantId,commandId:key.commandId,jobId,kind:"evidence.finalize" as const,requestHash:key.requestHash};
    const objectById=async(id:string)=>(await db.$client.query<Record<string,unknown>>("SELECT * FROM app.evidence_object WHERE tenant_id=$1 AND id=$2",[tenantId,id])).rows[0];
    const identity=await readCommandIdentity(db,tenantId,key.commandId);
    if(identity){if(identity.jobId!==jobId||identity.kind!==spec.kind||identity.requestHash!==key.requestHash)throw new EvidenceError("COMMAND_CONFLICT");
      const stored=await findStoredResult(db,tenantId,key.commandId);if(stored.found)return objectById((stored.result as {evidenceId:string}).evidenceId);}
    await refuseLockedNewSource(db,jobId);
    const existing=(await db.$client.query<Record<string,unknown>>("SELECT * FROM app.evidence_object WHERE tenant_id=$1 AND upload_id=$2",[tenantId,input.uploadId])).rows[0];
    if(existing){if(existing.object_version_id!==input.objectVersionId||existing.evidence_type!==input.evidenceType)throw new EvidenceError("COMMAND_CONFLICT");
      try{if(await claimCommandIdentity(db,spec)==="new"){
        await storeCommandResult(db,{tenantId,commandId:key.commandId,result:{evidenceId:existing.id}});
        if(completing)await completing(db);
      }}
      catch(error){if(error instanceof Error&&error.message==="IDEMPOTENCY_CONFLICT")throw new EvidenceError("COMMAND_CONFLICT");throw error}
      return existing;}
    if(claimForInsert){try{await claimCommandIdentity(db,spec)}catch(error){if(error instanceof Error&&error.message==="IDEMPOTENCY_CONFLICT")throw new EvidenceError("COMMAND_CONFLICT");throw error}}
    return undefined;
  }

  private reject(context:VerifiedTenantContext,id:string,code:string,objectVersionId:string|null){return withTenant(this.pool,context,db=>db.$client.query(`UPDATE app.evidence_upload SET state='rejected',rejection_code=$3 WHERE tenant_id=$1 AND id=$2 AND state IN ('pending','quarantined') AND object_version_id IS NOT DISTINCT FROM $4`,[context.tenantId,id,code,objectVersionId])).catch(rethrowJobWorkState).then(()=>undefined);}

  async linkAndAssertProof(context:VerifiedTenantContext,input:{id:string;evidenceId:string;jobId:string;scopeItemId:string|null;requiredEvidenceType:string}){
    return withTenant(this.pool,context,async db=>{await checkPostLockSourceLifecycle(db,input.jobId);await requireLiveJob(db,input.jobId);await lockJobProofAuthority(db,input.jobId);const result=await db.$client.query(`INSERT INTO app.evidence_link(id,tenant_id,evidence_id,job_id,scope_item_id,required_evidence_type)
      SELECT $1::uuid,$2::uuid,e.id,$3::uuid,$4::uuid,$5::varchar FROM app.evidence_object e JOIN app.evidence_upload u ON (u.tenant_id,u.id)=(e.tenant_id,e.upload_id)
      WHERE e.tenant_id=$2 AND e.id=$6 AND e.job_id=$3 AND e.scope_item_id IS NOT DISTINCT FROM $4::uuid AND e.evidence_type=$5::varchar AND e.kind='original' AND u.state='verified' RETURNING *`,[input.id,context.tenantId,input.jobId,input.scopeItemId,input.requiredEvidenceType,input.evidenceId]);
      if(!result.rows[0])throw new EvidenceError("EVIDENCE_NOT_AUTHORIZED");return result.rows[0];}).catch(rethrowJobWorkState);
  }

  async registerPreview(context: VerifiedTenantContext, raw: unknown) {
    const input=z.object({id:UUID,originalEvidenceId:UUID,objectKey:z.string().min(1).max(1024),objectVersionId:z.string().min(1).max(1024),contentType:z.enum(["image/jpeg","image/png","image/webp"]),maximumBytes:z.number().int().positive().max(5_000_000)}).parse(raw);
    if(!input.objectKey.startsWith(`tenants/${context.tenantId}/uploads/${input.originalEvidenceId}/original/`))throw new EvidenceError("OBJECT_INVALID","invalid_preview");
    const object=await this.storage.readExactVersion(input.objectKey,input.objectVersionId);
    if(object.key!==input.objectKey || object.byteLength!==object.bytes.byteLength || object.versionId!==input.objectVersionId || object.contentType!==input.contentType || object.byteLength>input.maximumBytes)throw new EvidenceError("OBJECT_INVALID","invalid_preview");
    return withTenant(this.pool,context,async db=>{const original=(await db.$client.query<{job_id:string;scope_item_id:string|null;evidence_type:string;retention_class:string;device_captured_at:Date|null;server_received_at:Date}>(`SELECT job_id,scope_item_id,evidence_type,retention_class,device_captured_at,server_received_at FROM app.evidence_object WHERE tenant_id=$1 AND id=$2 AND kind='original'`,[context.tenantId,input.originalEvidenceId])).rows[0];if(!original)throw new EvidenceError("EVIDENCE_NOT_AUTHORIZED");await checkPostLockSourceLifecycle(db,original.job_id);await requireLiveJob(db,original.job_id);const result=await db.$client.query(`INSERT INTO app.evidence_object(id,tenant_id,upload_id,job_id,scope_item_id,kind,original_evidence_id,evidence_type,object_key,object_version_id,sha256,byte_length,content_type,retention_class,device_captured_at,server_received_at,server_verified_at) VALUES($1,$2,NULL,$3,$4,'preview',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp()) RETURNING *`,[input.id,context.tenantId,original.job_id,original.scope_item_id,input.originalEvidenceId,original.evidence_type,input.objectKey,input.objectVersionId,sha256(object.bytes),object.byteLength,object.contentType,original.retention_class,original.device_captured_at,original.server_received_at]);return result.rows[0];}).catch(rethrowJobWorkState);
  }

  async authorizedDownloadUrl(context:VerifiedTenantContext,raw:unknown){const input=evidenceAccessSchema.parse(raw);const row=await withTenant(this.pool,context,async db=>(await db.$client.query<{object_key:string;object_version_id:string}>(`SELECT object_key,object_version_id FROM app.evidence_object WHERE tenant_id=$1 AND id=$2 AND job_id=$3 AND scope_item_id IS NOT DISTINCT FROM $4 AND kind='original'`,[context.tenantId,input.evidenceId,input.jobId,input.scopeItemId])).rows[0]).catch(rethrowJobWorkState);if(!row)throw new EvidenceError("EVIDENCE_NOT_AUTHORIZED");return this.storage.createDownloadUrl({key:row.object_key,versionId:row.object_version_id,expiresInSeconds:input.expiresInSeconds});}

  async cleanupExpiredOrphans(context:VerifiedTenantContext,now=new Date()) { const rows=await withTenant(this.pool,context,async db=>(await db.$client.query<{id:string;object_key:string;object_version_id:string|null}>(`SELECT id,object_key,object_version_id FROM app.evidence_upload u WHERE tenant_id=$1 AND state IN ('pending','quarantined') AND retention_class='transient_upload' AND expires_at<$2 AND NOT EXISTS(SELECT 1 FROM app.evidence_object e WHERE (e.tenant_id,e.upload_id)=(u.tenant_id,u.id))`,[context.tenantId,now])).rows).catch(rethrowJobWorkState); for(const row of rows){if(row.object_version_id)await this.storage.deleteExactVersion(row.object_key,row.object_version_id);await this.reject(context,row.id,"orphan_expired",row.object_version_id);} return rows.length; }
}
