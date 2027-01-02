import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { EvidenceError, hasCompleteImage } from "./evidence.js";
import { authorizePracticeJob, PracticeAccessError } from "./practice-session.js";
import { withTenant } from "./tenant-context.js";
import { v2ProofEditor } from "./v2-proof-requirement.js";
import { requireV2Features } from "./v2-feature-gate.js";

const walkPhoto = z.strictObject({
  version: z.literal("walk-photo.v1"), jobId: z.uuid(), photoId: z.uuid(), capturedAt: z.iso.datetime(),
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  bytes: z.instanceof(Uint8Array).refine(bytes => bytes.length > 0 && bytes.length <= 20 * 1024 * 1024),
});

/**
 * Pilot ceilings while originals live in Postgres, so one firm can't fill the database or the nightly backup: one photo,
 * photos and bytes per job, and bytes per firm. Moving walk photo originals to the object store is owed before sales open
 * (WALK-PHOTO-2). Callers pass their own limits only in tests.
 */
const MB = 1024 * 1024;
export type WalkPhotoLimits = { photoBytes: number; photosPerJob: number; jobBytes: number; firmBytes: number };
/** Rehearsal keeps the 20 MB photo cap; the pilot's is 5 MB (the phone shrinks photos to about 0.3 to 0.8 MB first). */
export const WALK_PHOTO_LIMITS: Readonly<WalkPhotoLimits> = Object.freeze({ photoBytes: 20 * MB, photosPerJob: 100, jobBytes: 100 * MB, firmBytes: 500 * MB });
export const WALK_PHOTO_PILOT_LIMITS: Readonly<WalkPhotoLimits> = Object.freeze({ ...WALK_PHOTO_LIMITS, photoBytes: 5 * MB });
export const walkPhotoLimits = (env: NodeJS.ProcessEnv = process.env) =>
  env.JOBGUARD_ENV === "synthetic_demo" ? WALK_PHOTO_LIMITS : WALK_PHOTO_PILOT_LIMITS;

export type WalkPhotoLimitCode = "PHOTO_TOO_LARGE" | "JOB_PHOTO_LIMIT" | "FIRM_PHOTO_SPACE_FULL";
export class WalkPhotoLimitError extends Error {
  constructor(readonly code: WalkPhotoLimitCode) { super(code); this.name = "WalkPhotoLimitError"; }
}

/** Rehearsal, and (G1 walk 28 Dec) the V2 pilot on a pilot-marked database, as every pilot write. Shut everywhere else. */
async function walkPhotosOpen(pool: Pool) {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || !["synthetic_demo", "pilot_no_charge"].includes(process.env.JOBGUARD_ENV ?? ""))
    throw new PracticeAccessError("NOT_FOUND");
  await requireV2Features(pool, "open");
}

export type WalkPhotoSaved = { version: "walk-photo-saved.v1"; jobId: string; photoId: string; sha256: string };

/**
 * WALK-PHOTO (replaces #973): the original bytes of a photo taken on the walk. The walk entry comes first and names the
 * photo (app.v2_walk_entry kind 'photo', photo_id). A walk happens before the quote, and the evidence store takes uploads
 * only on live jobs, so the original is kept in app.v2_walk_photo_original (2354), once, on the job whose walk named it.
 * Firm-locked like the walk; nothing is sent anywhere.
 */
export async function saveV2WalkPhoto(pool: Pool, session: string, raw: unknown,
  limits: WalkPhotoLimits = walkPhotoLimits()): Promise<WalkPhotoSaved> {
  await walkPhotosOpen(pool);
  const { jobId, photoId, contentType, capturedAt, bytes: input } = walkPhoto.parse(raw);
  const bytes = Buffer.from(input);
  const { context } = await authorizePracticeJob(pool, session, jobId);
  if (!await hasCompleteImage(bytes, contentType)) throw new EvidenceError("OBJECT_INVALID");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { tenantId } = context;
  const result: WalkPhotoSaved = { version: "walk-photo-saved.v1", jobId: jobId.toLowerCase(), photoId: photoId.toLowerCase(), sha256: digest };
  const outcome = await withTenant(pool, context, async (db): Promise<WalkPhotoSaved | WalkPhotoLimitCode> => {
    const editor = await v2ProofEditor(db, session);
    if (!editor) throw new PracticeAccessError("NOT_FOUND");
    const sql = db.$client;
    // One photo save at a time per tenant, so two tabs store a photo once and can't both slip under a ceiling.
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`v2-walk-photo-original:${tenantId}`]);
    // Only a photo this job's walk already named: an unknown ID, or another job's, is not disclosed.
    const { rowCount: named } = await sql.query(`SELECT 1 FROM app.v2_walk_entry
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3) AND kind = 'photo' AND expected_version = 0`, [tenantId, jobId, photoId]);
    if (!named) throw new PracticeAccessError("NOT_FOUND");
    const { rows: [prior] } = await sql.query<{ sha256: string }>(`SELECT sha256 FROM app.v2_walk_photo_original
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3)`, [tenantId, jobId, photoId]);
    // An exact retry replays; different bytes under the same photo are refused (the first stays).
    if (prior) { if (prior.sha256 !== digest) throw new EvidenceError("OBJECT_INVALID"); return result; }
    // Ceilings: forced RLS and the firm lock mean these sums only see this firm's photos.
    const { rows: [used] } = await sql.query<{ onJob: number; jobBytes: string; firmBytes: string }>(`SELECT
      count(*) FILTER (WHERE job_id = $2)::int AS "onJob",
      coalesce(sum(octet_length(bytes)) FILTER (WHERE job_id = $2), 0)::text AS "jobBytes",
      coalesce(sum(octet_length(bytes)), 0)::text AS "firmBytes"
      FROM app.v2_walk_photo_original WHERE tenant_id = $1`, [tenantId, jobId]);
    if (!used) throw new Error("walk photo space read returned no row");
    const size = BigInt(bytes.length);
    const refused: WalkPhotoLimitCode | null = bytes.length > limits.photoBytes ? "PHOTO_TOO_LARGE"
      : used.onJob >= limits.photosPerJob || BigInt(used.jobBytes) + size > BigInt(limits.jobBytes) ? "JOB_PHOTO_LIMIT"
      : BigInt(used.firmBytes) + size > BigInt(limits.firmBytes) ? "FIRM_PHOTO_SPACE_FULL" : null;
    if (refused) {
      // Nothing is dropped silently: the refusal is audited (IDs and the reason only) and the builder is told.
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.walk_photo.refused", subjectType: "job", subjectRef: jobId.toLowerCase(),
        payload: { references: { jobId: jobId.toLowerCase(), photoId: photoId.toLowerCase(), reason: refused.toLowerCase() } } }]);
      return refused;
    }
    await sql.query(`INSERT INTO app.v2_walk_photo_original
      (tenant_id, job_id, photo_id, content_type, sha256, bytes, device_captured_at, actor_membership_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [tenantId, jobId, photoId, contentType, digest, bytes, capturedAt, editor]);
    await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
      eventType: "v2.walk_photo.saved", subjectType: "job", subjectRef: jobId.toLowerCase(),
      payload: { references: { jobId: jobId.toLowerCase(), photoId: photoId.toLowerCase() }, hashes: { photo: digest } } }]);
    return result;
  });
  if (typeof outcome === "string") throw new WalkPhotoLimitError(outcome);
  return outcome;
}

/** The saved original of a walk photo on this job, for the walk screen's thumbnail. Null when it has none yet. */
export async function readV2WalkPhoto(pool: Pool, session: string, jobId: string, photoId: string) {
  await walkPhotosOpen(pool);
  if (!z.uuid().safeParse(photoId).success) throw new PracticeAccessError("NOT_FOUND");
  const { context } = await authorizePracticeJob(pool, session, jobId);
  return withTenant(pool, context, async db => {
    const { rows: [row] } = await db.$client.query<{ contentType: string; bytes: Buffer }>(`
      SELECT content_type AS "contentType", bytes FROM app.v2_walk_photo_original
      WHERE (tenant_id, job_id, photo_id) = ($1, $2, $3)`, [context.tenantId, jobId, photoId]);
    return row ?? null;
  });
}
