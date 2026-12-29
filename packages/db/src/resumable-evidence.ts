import { randomUUID } from "node:crypto";
import { appendAuditBatch } from "./audit.js";
import type { Pool } from "pg";
import { z } from "zod";
import { sha256, type PrivateVersionedStorage } from "@jobguard/storage";
import { EvidenceError, EvidenceService, StorageAccessRefusedError, syntheticMediaUploadSchema } from "./evidence.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { mapRequestBindingRefusal } from "./request-binding-error.js";
import { requireLiveJob } from "./watchdog.js";
import { refuseLockedNewSource } from "./job-work-state-sources.js";

const uuid = z.guid();
const maximumUploadLifetimeMs = 24 * 60 * 60 * 1000;
const identity = { version: z.literal("resumable-evidence.v1"), uploadId: uuid, jobId: uuid, actorMembershipId: uuid };
const access = z.object(identity).strict();
const chunk = z.object({ ...identity, offset: z.number().int().min(0).max(25_000_000),
  bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length > 0 && bytes.length <= 1_000_000) }).strict();
const begin = syntheticMediaUploadSchema.extend({ version: identity.version, id: uuid, actorMembershipId: uuid }).strict();
const finish = access.extend({ commandId: uuid, evidenceType: z.string().min(1).max(40) }).strict();
type Access = z.infer<typeof access>;
const actorV1 = z.object({ membershipId: uuid, identityUserId: uuid }).strict();
type Actor = z.infer<typeof actorV1>;
type Upload = { id: string; starter_membership_id: string | null; object_key: string; expected_content_type: string; maximum_bytes: string;
  state: string; expires_at: Date };
const bindingNotFound = () => new ResumableEvidenceError("NOT_FOUND");

export class ResumableEvidenceError extends Error {
  constructor(readonly code: "DISABLED" | "NOT_FOUND" | "CONFLICT" | "LIMIT" | "INCOMPLETE") {
    super(code); this.name = "ResumableEvidenceError";
  }
}

/** DARK: database-backed synthetic bytes only. No controller, provider or upload URL.
 * The caller passes the verified context and its session actor; membership is rechecked on every operation.
 * Sequential offsets make interruptions resumable without a second upload/session identity.
 * maximumBytes is the exact encrypted-local-file plaintext length for this protocol.
 */
export class ResumableEvidenceService {
  constructor(private readonly pool: Pool, private readonly enabled = false) {}

  /** Copied and validated before the first await, so a caller cannot change it mid-operation. */
  private actor(raw: unknown): Actor {
    const parsed = actorV1.safeParse(raw);
    if (!parsed.success) throw new ResumableEvidenceError("NOT_FOUND");
    return parsed.data;
  }

  /** Every action (begin, status, append, finalize) re-checks, in its own transaction: the membership, and for a contractor job the
   * caller's current cover to log extras on it (E-b, plan #1271 G3), so a grant revoked mid-upload stops the next step. */
  private async authorize(db: TenantTransaction, context: VerifiedTenantContext, actor: Actor, input: Access) {
    if (actor.membershipId !== input.actorMembershipId)
      throw new ResumableEvidenceError("NOT_FOUND");
    const allowed = await db.$client.query(`SELECT 1 FROM app.job_commercial_track t
      JOIN app.membership m ON m.tenant_id=t.tenant_id
      WHERE t.tenant_id=$1 AND t.job_id=$2 AND t.environment='synthetic_demo'
      AND m.id=$3 AND m.id=app.current_actor() AND m.identity_user_id=$4 AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
      AND (t.job_track='small_builder' OR app.contractor_job_allowed(m.id,'extra.log',t.job_id))`,
    [context.tenantId, input.jobId, actor.membershipId, actor.identityUserId]);
    if (!allowed.rows[0]) throw new ResumableEvidenceError("NOT_FOUND");
    await requireLiveJob(db, input.jobId);
  }

  private async audit(db: TenantTransaction, input: Access, eventType: string, references: Record<string, string> = {}) {
    await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${input.actorMembershipId}`,
      eventType, subjectType: "evidence_upload", subjectRef: input.uploadId,
      payload: { references: { jobId: input.jobId, ...references } } }]);
  }

  private checkEnabled() { if (!this.enabled) throw new ResumableEvidenceError("DISABLED"); }

  async begin(context: VerifiedTenantContext, rawActor: unknown, raw: unknown) {
    this.checkEnabled();
    const actor = this.actor(rawActor);
    const parsed = begin.parse(raw);
    const now = Date.now();
    if (parsed.expiresAt.getTime() <= now) throw new ResumableEvidenceError("LIMIT");
    const input = { ...parsed, expiresAt: new Date(Math.min(parsed.expiresAt.getTime(), now + maximumUploadLifetimeMs)) };
    const target = { ...input, uploadId: input.id };
    await mapRequestBindingRefusal(withTenant(this.pool, context, db => this.authorize(db, context, actor, target)), bindingNotFound);
    const evidence = new EvidenceService(this.pool, this.storage(context, actor, target), true);
    // The existing two-phase command owns identity, labelled client hash/time and expiry.
    const result = await mapRequestBindingRefusal(evidence.beginUpload(context, input, async (db, _upload, fresh) => {
      await this.authorize(db, context, actor, target);
      if (fresh) await this.audit(db, target, "evidence.upload_started");
    }).catch(error => {
      if (error instanceof EvidenceError && error.code === "UPLOAD_NOT_FOUND") throw bindingNotFound();
      throw error;
    }), bindingNotFound);
    const { uploadUrl: _url, ...upload } = result;
    return { version: "resumable-evidence.v1" as const, upload };
  }

  private async readUpload(db: TenantTransaction, context: VerifiedTenantContext, actor: Actor, input: Access, lock = true) {
    await this.authorize(db, context, actor, input);
    const row = (await db.$client.query<Upload>(`SELECT id,starter_membership_id,object_key,expected_content_type,maximum_bytes,state,expires_at
      FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2 AND job_id=$3${lock ? " FOR UPDATE" : ""}`,
    [context.tenantId, input.uploadId, input.jobId])).rows[0];
    if (!row || row.starter_membership_id !== actor.membershipId) throw new ResumableEvidenceError("NOT_FOUND");
    return row;
  }

  private async parts(db: TenantTransaction, context: VerifiedTenantContext, uploadId: string) {
    return (await db.$client.query<{ byte_offset: number; bytes: Buffer }>(`SELECT byte_offset,bytes
      FROM app.synthetic_evidence_chunk WHERE tenant_id=$1 AND upload_id=$2 ORDER BY byte_offset`,
    [context.tenantId, uploadId])).rows;
  }

  async status(context: VerifiedTenantContext, rawActor: unknown, raw: unknown) {
    this.checkEnabled();
    const actor = this.actor(rawActor);
    const input = access.parse(raw);
    return mapRequestBindingRefusal(withTenant(this.pool, context, async db => {
      const upload = await this.readUpload(db, context, actor, input, false);
      const parts = await this.parts(db, context, input.uploadId);
      return { version: "resumable-evidence.v1" as const, state: upload.state,
        nextOffset: parts.reduce((total, part) => total + part.bytes.length, 0) };
    }), bindingNotFound);
  }

  async append(context: VerifiedTenantContext, rawActor: unknown, raw: unknown) {
    this.checkEnabled();
    const actor = this.actor(rawActor);
    const input = chunk.parse(raw);
    // Copy before the first await so the caller cannot mutate an in-flight payload.
    const bytes = Buffer.from(input.bytes);
    return mapRequestBindingRefusal(withTenant(this.pool, context, async db => {
      const upload = await this.readUpload(db, context, actor, input);
      await refuseLockedNewSource(db, input.jobId);
      if (upload.state !== "pending" || upload.expires_at.getTime() <= Date.now()) throw new ResumableEvidenceError("CONFLICT");
      const parts = await this.parts(db, context, input.uploadId);
      const nextOffset = parts.reduce((total, part) => total + part.bytes.length, 0);
      const previous = parts.find(part => part.byte_offset === input.offset);
      if (previous) {
        if (!previous.bytes.equals(bytes)) throw new ResumableEvidenceError("CONFLICT");
        return { nextOffset };
      }
      if (input.offset !== nextOffset) throw new ResumableEvidenceError("CONFLICT");
      if (nextOffset + bytes.length > Number(upload.maximum_bytes)) throw new ResumableEvidenceError("LIMIT");
      await db.$client.query(`INSERT INTO app.synthetic_evidence_chunk(tenant_id,upload_id,byte_offset,bytes)
        VALUES($1,$2,$3,$4)`, [context.tenantId, input.uploadId, input.offset, bytes]);
      await this.audit(db, input, "evidence.chunk_appended", { offset: String(input.offset) });
      return { nextOffset: nextOffset + bytes.length };
    }), bindingNotFound);
  }

  async finalize(context: VerifiedTenantContext, rawActor: unknown, raw: unknown) {
    this.checkEnabled();
    const actor = this.actor(rawActor);
    const input = finish.parse(raw);
    const object = await mapRequestBindingRefusal(withTenant(this.pool, context, async db => {
      const upload = await this.readUpload(db, context, actor, input);
      const parts = await this.parts(db, context, input.uploadId);
      const bytes = Buffer.concat(parts.map(part => part.bytes));
      if (bytes.length < Number(upload.maximum_bytes)) throw new ResumableEvidenceError("INCOMPLETE");
      return { key: upload.object_key, versionId: `synthetic-${sha256(bytes)}`, bytes,
        byteLength: bytes.length, contentType: upload.expected_content_type };
    }), bindingNotFound);
    // No client-supplied object version or digest becomes authoritative. The finaliser
    // verifies the server-read bytes against the labelled client expectation as usual.
    return mapRequestBindingRefusal(new EvidenceService(this.pool, this.storage(context, actor, input, true), true).finalize(context, {
      commandId: input.commandId, uploadId: input.uploadId, objectVersionId: object.versionId, evidenceType: input.evidenceType,
    }, async db => {
      await this.authorize(db, context, actor, input);
      await this.audit(db, input, "evidence.upload_finalized", { commandId: input.commandId });
    }).catch(error => {
      throw error instanceof StorageAccessRefusedError ? new ResumableEvidenceError("NOT_FOUND") : error;
    }), bindingNotFound);
  }

  /** Use with the existing ProofCommandService so stage completion re-reads these exact bytes. */
  storageForProof(context: VerifiedTenantContext, rawActor: unknown, raw: unknown): PrivateVersionedStorage {
    this.checkEnabled();
    return this.storage(context, this.actor(rawActor), access.parse(raw));
  }

  private storage(context: VerifiedTenantContext, actor: Actor, input: Access, finalizing = false): PrivateVersionedStorage {
    return {
      createUploadUrl: async () => "synthetic-resumable.invalid",
      createDownloadUrl: async () => { throw new ResumableEvidenceError("DISABLED"); },
      deleteExactVersion: async () => { throw new ResumableEvidenceError("DISABLED"); },
      readExactVersion: async (key, versionId) => mapRequestBindingRefusal(withTenant(this.pool, context, async db => {
        // Lost authority is not a missing object: never let the finaliser reject the upload for it.
        const upload = await this.readUpload(db, context, actor, input).catch(error => {
          throw finalizing && error instanceof ResumableEvidenceError && error.code === "NOT_FOUND" ? new StorageAccessRefusedError() : error;
        });
        const parts = await this.parts(db, context, input.uploadId);
        const bytes = Buffer.concat(parts.map(part => part.bytes));
        if (key !== upload.object_key || versionId !== `synthetic-${sha256(bytes)}`) throw new EvidenceError("OBJECT_INVALID");
        return { key, versionId, bytes, byteLength: bytes.length, contentType: upload.expected_content_type };
      }), bindingNotFound),
    };
  }
}
