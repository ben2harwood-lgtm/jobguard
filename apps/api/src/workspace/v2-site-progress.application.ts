import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { appendAuditBatch, DEMO_TENANT_ID, listConfirmedPracticeScopes, PracticeAccessError, v2ProofEditor, withTenant,
  type TenantTransaction } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";

/**
 * V2-C5 (H1 B8): the builder marks each scope item's site work done, so the handover release (G3), which needs
 * every scope item complete, can go. The proof item is the exception: it completes only through the proof card,
 * with its photo. Uses main's existing app.transition_scope_progress (start, then complete); no new SQL.
 */
export const siteProgressCommandV1 = z.strictObject({
  version: z.literal("v2-site-progress-command.v1"), scopeItemId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
});
export type SiteProgressCommand = z.infer<typeof siteProgressCommandV1>;

export class SiteProgressError extends Error {
  constructor(readonly code: "SITE_PROGRESS_INVALID" | "SITE_PROGRESS_NOT_FOUND" | "SITE_PROGRESS_JOB_NOT_LIVE" |
    "SITE_PROGRESS_PROOF_REQUIRED" | "SITE_PROGRESS_REVISION_CONFLICT" | "SITE_PROGRESS_EDITOR_REQUIRED") {
    super(code);
  }
}

export type SiteProgressItem = { scopeItemId: string; description: string; stage: "not_started" | "in_progress" | "complete";
  revision: number; proofItem: boolean };
export type SiteProgressView = { version: "v2-site-progress.v1"; jobId: string; live: boolean; items: SiteProgressItem[];
  allComplete: boolean };

export class SiteProgressApplication {
  private readonly access: PracticeAccess;

  constructor(private readonly pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
  }

  async view(jobId: string): Promise<SiteProgressView> {
    const { context } = await this.authorize(jobId);
    return withTenant(this.pool, context, db => this.project(db, jobId));
  }

  async markDone(jobId: string, input: unknown): Promise<SiteProgressView> {
    const { context } = await this.authorize(jobId);
    const parsed = siteProgressCommandV1.safeParse(input);
    if (!parsed.success) throw new SiteProgressError("SITE_PROGRESS_INVALID");
    const command = parsed.data;
    const sessionId = this.sessionId;
    if (!sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return withTenant(this.pool, context, async db => {
      const editor = await v2ProofEditor(db, sessionId);
      if (!editor) throw new SiteProgressError("SITE_PROGRESS_EDITOR_REQUIRED");
      const before = await this.project(db, jobId);
      const item = before.items.find(row => row.scopeItemId === command.scopeItemId);
      if (!item) throw new SiteProgressError("SITE_PROGRESS_NOT_FOUND");
      if (!before.live) throw new SiteProgressError("SITE_PROGRESS_JOB_NOT_LIVE");
      if (item.proofItem) throw new SiteProgressError("SITE_PROGRESS_PROOF_REQUIRED");
      // Pressing again on a finished item changes nothing and records nothing. The progress function itself
      // locks the row and checks the revision, so a concurrent press is refused, not doubled.
      if (item.stage === "complete") return before;
      if (item.revision !== command.expectedRevision) throw new SiteProgressError("SITE_PROGRESS_REVISION_CONFLICT");
      let revision = item.revision;
      try {
        if (item.stage === "not_started") revision = await this.transition(db, jobId, item.scopeItemId, revision, "in_progress", "start");
        await this.transition(db, jobId, item.scopeItemId, revision, "complete", "complete");
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "40001" || code === "22023") throw new SiteProgressError("SITE_PROGRESS_REVISION_CONFLICT");
        throw error;
      }
      // Main's audit seal admits "completed" events only from its checked operations, so this one is "recorded".
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.site_progress.recorded", subjectType: "job", subjectRef: jobId,
        payload: { references: { jobId, scopeItemId: item.scopeItemId }, classifications: { action: "operational" } } }]);
      return this.project(db, jobId);
    });
  }

  private async transition(db: TenantTransaction, jobId: string, scopeItemId: string, expected: number, to: string, reason: string) {
    const { rows: [row] } = await db.$client.query<{ revision: number }>(
      "SELECT revision FROM app.transition_scope_progress($1,$2,$3,$4,$5,$6)",
      [DEMO_TENANT_ID, jobId, scopeItemId, expected, to, reason]);
    return row!.revision;
  }

  private async project(db: TenantTransaction, jobId: string): Promise<SiteProgressView> {
    const [proof] = await listConfirmedPracticeScopes(db, DEMO_TENANT_ID, jobId, 1);
    const { rows } = await db.$client.query<{ scope_item_id: string; stage: SiteProgressItem["stage"]; revision: number;
      description: string | null }>(
      // Confirmed scope, plus approved "new work" extras: approving one gives it a progress row but leaves its
      // identity reserved, and the handover still needs it done. Approvals are immutable and a later price change
      // (pending or rejected) leaves the last one standing, so inclusion and description come from the latest
      // approval, never from the variation's current state.
      `SELECT p.scope_item_id, p.stage, p.revision,
         COALESCE((SELECT r.description FROM app.scope_revision r WHERE (r.tenant_id, r.job_id, r.scope_item_id) = (p.tenant_id, p.job_id, p.scope_item_id)
          ORDER BY r.revision DESC LIMIT 1),
          (SELECT vr.description FROM app.variation v
            JOIN app.variation_approval a ON (a.tenant_id, a.job_id, a.variation_id) = (v.tenant_id, v.job_id, v.id)
            JOIN app.variation_revision vr ON (vr.tenant_id, vr.job_id, vr.id) = (a.tenant_id, a.job_id, a.revision_id)
           WHERE (v.tenant_id, v.job_id, v.scope_item_id) = (p.tenant_id, p.job_id, p.scope_item_id) AND v.existing_scope_item_id IS NULL
           ORDER BY a.revision DESC LIMIT 1)) AS description
       FROM app.scope_progress p JOIN app.scope_identity s ON (s.tenant_id, s.job_id, s.id) = (p.tenant_id, p.job_id, p.scope_item_id)
       WHERE p.tenant_id = $1 AND p.job_id = $2 AND (s.state = 'confirmed' OR EXISTS (SELECT 1 FROM app.variation v
         JOIN app.variation_approval a ON (a.tenant_id, a.job_id, a.variation_id) = (v.tenant_id, v.job_id, v.id)
         WHERE (v.tenant_id, v.job_id, v.scope_item_id) = (p.tenant_id, p.job_id, p.scope_item_id)
           AND v.existing_scope_item_id IS NULL))
       ORDER BY s.created_at, s.id`, [DEMO_TENANT_ID, jobId]);
    const { rows: [activation] } = await db.$client.query(
      "SELECT 1 FROM app.job_activation WHERE tenant_id = $1 AND job_id = $2", [DEMO_TENANT_ID, jobId]);
    const items = rows.map(row => ({ scopeItemId: row.scope_item_id, description: row.description ?? "Scope item",
      stage: row.stage, revision: row.revision, proofItem: row.scope_item_id === proof?.id }));
    return { version: "v2-site-progress.v1", jobId, live: Boolean(activation), items,
      allComplete: items.length > 0 && items.every(item => item.stage === "complete") };
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
