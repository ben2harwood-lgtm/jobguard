import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { hasCompleteImage, EvidenceError } from "./evidence.js";
import { lockJobProofAuthority } from "./job-proof-statement.js";
import { refuseLockedNewSource, rethrowJobWorkState } from "./job-work-state-sources.js";
import { authorizePracticeJob, PracticeAccessError } from "./practice-session.js";
import { withTenant } from "./tenant-context.js";
import { v2ProofEditor } from "./v2-proof-requirement.js";
import { claimCommandIdentity, requestHashFor, requireLiveJob } from "./watchdog.js";

const sitePhoto = z.strictObject({
  version: z.literal("site-photo.v1"), commandId: z.uuid(), jobId: z.uuid(),
  expectedVersion: z.literal(0), capturedAt: z.iso.datetime(),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length > 0 && bytes.length <= 20 * 1024 * 1024),
});

/** One append-only, unscoped practice photo. Unlike staged proof, the whole original is
 * here already, so pending, quarantine, SQL verification and audit can commit together. */
export async function saveV2SitePhoto(pool: Pool, session: string, raw: unknown) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo")
    throw new PracticeAccessError("NOT_FOUND");
  const { jobId, commandId, contentType, capturedAt, bytes: input } = sitePhoto.parse(raw);
  const bytes = Buffer.from(input);
  const { context } = await authorizePracticeJob(pool, session, jobId);
  if (!await hasCompleteImage(bytes, contentType)) throw new EvidenceError("OBJECT_INVALID");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { tenantId } = context;
  const objectKey = `tenants/${tenantId}/uploads/${commandId}/original`;
  const objectVersion = `site-${digest}`;
  const result = { version: "site-photo-saved.v1", jobId, commandId, sha256: digest };
  return withTenant(pool, context, async db => {
    const editor = await v2ProofEditor(db, session);
    if (!editor) throw new PracticeAccessError("NOT_FOUND");
    await requireLiveJob(db, jobId);
    await lockJobProofAuthority(db, jobId);
    const kind = "evidence.begin_upload";
    const requestHash = requestHashFor(kind, jobId, { editor, capturedAt, contentType, digest, type: "site_photo" });
    const claim = await claimCommandIdentity(db, { tenantId, commandId, jobId, kind, requestHash });
    if (claim === "same") return result;
    await refuseLockedNewSource(db, jobId);
    const sql = db.$client;
    await sql.query(`INSERT INTO app.evidence_upload
      (tenant_id,id,job_id,object_key,expected_sha256,expected_content_type,maximum_bytes,retention_class,device_captured_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'standard_evidence',$8,clock_timestamp()+interval '1 hour')`,
    [tenantId, commandId, jobId, objectKey, digest, contentType, bytes.length, capturedAt]);
    await sql.query(`INSERT INTO app.synthetic_evidence_original
      (tenant_id,upload_id,job_id,object_key,object_version_id,environment,content_type,bytes)
      VALUES ($1,$2,$3,$4,$5,'synthetic_demo',$6,$7)`,
    [tenantId, commandId, jobId, objectKey, objectVersion, contentType, bytes]);
    await sql.query("UPDATE app.evidence_upload SET state='quarantined',object_version_id=$3 WHERE tenant_id=$1 AND id=$2",
      [tenantId, commandId, objectVersion]);
    await sql.query(`SELECT app.verify_evidence_upload(tenant_id,upload_id,object_version_id,content_type,bytes)
      FROM app.synthetic_evidence_original WHERE tenant_id=$1 AND upload_id=$2 AND object_version_id=$3`,
    [tenantId, commandId, objectVersion]);
    await sql.query(`INSERT INTO app.evidence_object
      (tenant_id,id,upload_id,job_id,kind,evidence_type,object_key,object_version_id,sha256,byte_length,content_type,
       retention_class,device_captured_at,server_received_at,server_verified_at)
      SELECT tenant_id,id,id,job_id,'original','site_photo',object_key,object_version_id,expected_sha256,
        verified_byte_length,expected_content_type,retention_class,device_captured_at,server_received_at,server_verified_at
      FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2`, [tenantId, commandId]);
    await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
      eventType: "v2.site_photo.saved", subjectType: "job", subjectRef: jobId,
      payload: { references: { jobId, commandId }, hashes: { photo: digest } } }]);
    return result;
  // Outside review (Neon, cc8b5056): a locked or closed job refuses with its typed code, like EvidenceService, so the
  // phone marks the photo refused instead of sending it again.
  }).catch(rethrowJobWorkState);
}
