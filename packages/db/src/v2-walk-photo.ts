import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { EvidenceError, hasCompleteImage } from "./evidence.js";
import { authorizePracticeJob, PracticeAccessError } from "./practice-session.js";
import { withTenant } from "./tenant-context.js";
import { v2ProofEditor } from "./v2-proof-requirement.js";

const walkPhoto = z.strictObject({
  version: z.literal("walk-photo.v1"), jobId: z.uuid(), photoId: z.uuid(), capturedAt: z.iso.datetime(),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length > 0 && bytes.length <= 20 * 1024 * 1024),
});

export type WalkPhotoSaved = { version: "walk-photo-saved.v1"; jobId: string; photoId: string; sha256: string };

/**
 * WALK-PHOTO (replaces #973): the original bytes of a photo taken on the walk. The walk entry comes first and names the
 * photo (app.v2_walk_entry kind 'photo', photo_id). A walk happens before the quote, and the evidence store takes uploads
 * only on live jobs, so the original is kept in app.v2_walk_photo_original (2354), once, on the job whose walk named it.
 * Firm-locked like the walk; nothing is sent anywhere.
 */
export async function saveV2WalkPhoto(pool: Pool, session: string, raw: unknown): Promise<WalkPhotoSaved> {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo")
    throw new PracticeAccessError("NOT_FOUND");
  const { jobId, photoId, contentType, capturedAt, bytes: input } = walkPhoto.parse(raw);
  const bytes = Buffer.from(input);
  const { context } = await authorizePracticeJob(pool, session, jobId);
  if (!await hasCompleteImage(bytes, contentType)) throw new EvidenceError("OBJECT_INVALID");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { tenantId } = context;
  const result: WalkPhotoSaved = { version: "walk-photo-saved.v1", jobId: jobId.toLowerCase(), photoId: photoId.toLowerCase(), sha256: digest };
  return withTenant(pool, context, async db => {
    const editor = await v2ProofEditor(db, session);
    if (!editor) throw new PracticeAccessError("NOT_FOUND");
    const sql = db.$client;
    // One photo at a time per ID, so two tabs sending the same photo store it once.
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`v2-walk-photo-original:${tenantId}:${photoId.toLowerCase()}`]);
    // Only a photo this job's walk already named: an unknown ID, or another job's, is not disclosed.
    const { rowCount: named } = await sql.query(`SELECT 1 FROM app.v2_walk_entry
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3) AND kind = 'photo' AND expected_version = 0`, [tenantId, jobId, photoId]);
    if (!named) throw new PracticeAccessError("NOT_FOUND");
    const { rows: [prior] } = await sql.query<{ sha256: string }>(`SELECT sha256 FROM app.v2_walk_photo_original
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3)`, [tenantId, jobId, photoId]);
    // An exact retry replays; different bytes under the same photo are refused (the first stays).
    if (prior) { if (prior.sha256 !== digest) throw new EvidenceError("OBJECT_INVALID"); return result; }
    await sql.query(`INSERT INTO app.v2_walk_photo_original
      (tenant_id, job_id, photo_id, content_type, sha256, bytes, device_captured_at, actor_membership_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [tenantId, jobId, photoId, contentType, digest, bytes, capturedAt, editor]);
    await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
      eventType: "v2.walk_photo.saved", subjectType: "job", subjectRef: jobId.toLowerCase(),
      payload: { references: { jobId: jobId.toLowerCase(), photoId: photoId.toLowerCase() }, hashes: { photo: digest } } }]);
    return result;
  });
}

/** The saved original of a walk photo on this job, for the walk screen's thumbnail. Null when it has none yet. */
export async function readV2WalkPhoto(pool: Pool, session: string, jobId: string, photoId: string) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo")
    throw new PracticeAccessError("NOT_FOUND");
  if (!z.uuid().safeParse(photoId).success) throw new PracticeAccessError("NOT_FOUND");
  const { context } = await authorizePracticeJob(pool, session, jobId);
  return withTenant(pool, context, async db => {
    const { rows: [row] } = await db.$client.query<{ contentType: string; bytes: Buffer }>(`
      SELECT content_type AS "contentType", bytes FROM app.v2_walk_photo_original
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3)`, [context.tenantId, jobId, photoId]);
    return row ?? null;
  });
}
