import type { Pool } from "pg";
import { EvidenceError, EvidenceService } from "./evidence.js";
import { NorthsidePhotoStorage } from "./northside-photo-storage.js";
import { practicePng } from "./practice-photo.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

/** C4c: one refusal for every job the member may not log an extra on (unknown, another company's, out of scope, lost cover). */
export class SitePracticePhotoError extends Error {
  constructor(readonly code: "NOT_FOUND") { super(code); this.name = "SitePracticePhotoError"; }
}
/** A practice photo upload lives as long as the Northside default (60 minutes); there are no Northside run settings here. */
const uploadLifetimeMs = 60 * 60_000;

/**
 * C4c (plan #1290): the generated practice photo the contractor site screen attaches before a log, for any synthetic company,
 * under the caller's verified contractor context. The job gate is `contractor_job_allowed(member,'extra.log',job)` (it holds the
 * operative assignment and team rule) and no cancelled current work-order revision. It runs before the upload and again inside the begin and the finalize transactions, so a
 * member who loses the job between the steps gets no evidence row.
 */
export async function attachSitePracticePhoto(pool: Pool, context: VerifiedTenantContext, membershipId: string, jobId: string): Promise<{ photoEvidenceId: string; photoSha256: string }> {
  const gate = async (db: TenantTransaction) => {
    // A cancelled work order keeps its job live, so refuse it here as app.ent3a_extra_authority does for logging (#1303 Neon LATER).
    const allowed = (await db.$client.query<{ allowed: boolean }>(`SELECT coalesce(app.contractor_job_allowed($1,'extra.log',$2),false)
      AND NOT EXISTS(SELECT 1 FROM app.work_order w
       JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)
       JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id,r.id)=(w.tenant_id,w.id,cur.revision_id)
       WHERE w.job_id=$2 AND r.status='cancelled') AS allowed`, [membershipId, jobId])).rows[0]?.allowed;
    if (!allowed) throw new SitePracticePhotoError("NOT_FOUND");
  };
  await withTenant(pool, context, gate);
  const storage = NorthsidePhotoStorage.forTenant(pool, context, jobId), service = new EvidenceService(pool, storage), photo = practicePng();
  try {
    const upload = await service.beginUpload(context, { jobId, scopeItemId: null, expectedSha256: photo.sha256, contentType: "image/png", maximumBytes: 10_000,
      retentionClass: "standard_evidence", expiresAt: new Date(Date.now() + uploadLifetimeMs) }, async (db, pending) => { await gate(db); await storage.put(db, pending, "v1", photo.bytes); });
    await service.finalize(context, { uploadId: upload.id, objectVersionId: "v1", evidenceType: "site_photo" }, gate);
    return { photoEvidenceId: upload.id, photoSha256: photo.sha256 };
  } catch (error) {
    // The evidence service's own job checks (job gone or not live) answer like the gate.
    if (error instanceof EvidenceError) throw new SitePracticePhotoError("NOT_FOUND");
    throw error;
  }
}
