import type { Pool } from "pg";
import { v2ExpectedLabour, v2JobProfit } from "@jobguard/core";
import { PracticeAccessError, practiceOwnedJobsSql } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";
import { approvedExtrasTotalSql } from "./v2-approved-extras.js";
import { currentCrewDayRates } from "./v2-crew-cost-rate-repository.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";

/**
 * Read one statement snapshot of builder-owned commercial records, never findings. Q130B adds DF-5's material cost of
 * the current accepted quote revision, read in the same statement, after the owner check, so crew and customers never see it.
 * Quoted and extras use the same rules as the K5 payment schedule (accepted document snapshot
 * netPence, and the shared approved-extras rule), so the two screens agree to the penny.
 */
export class V2JobProfitRepository {
  constructor(private readonly pool: Pool) {}

  read(context: VerifiedTenantContext, jobId: string, actor: { membershipId: string; identityUserId: string; digest: string }) {
    return withTenant(this.pool, context, async db => {
      const owner = await db.$client.query(`SELECT 1 FROM app.membership
        WHERE tenant_id=$1 AND id=$2 AND identity_user_id=$3 AND role='owner'
        AND id=app.current_actor() AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
      [context.tenantId, actor.membershipId, actor.identityUserId]);
      if (!owner.rowCount) throw new PracticeAccessError("NOT_FOUND");
      const result = await db.$client.query<{ quoted: string | null; extras: string; costs: string;
        materials_cost: string | null; materials_priced: number | null; materials_uncosted: number | null }>(`
        ${practiceOwnedJobsSql()}
        SELECT q.snapshot->>'netPence' quoted,
          -- Q130B: DF-5's costed lines of the job's current accepted revision only; no seed for it means no figure.
          (SELECT sum(c.cost_pence)::text FROM app.v2_material_cost c
           WHERE (c.tenant_id,c.job_id,c.quote_revision_id)=(s.tenant_id,s.job_id,s.quote_revision_id)) materials_cost,
          CASE WHEN s.job_id IS NOT NULL THEN (SELECT count(*)::int FROM app.v2_material_cost c
           WHERE (c.tenant_id,c.job_id,c.quote_revision_id)=(s.tenant_id,s.job_id,s.quote_revision_id)) END materials_priced,
          jsonb_array_length(s.unknown) materials_uncosted,
          (SELECT x.pence FROM (${approvedExtrasTotalSql}) x)::text extras,
          (SELECT coalesce(sum(CASE f.document_type WHEN 'credit' THEN -f.net_pence ELSE f.net_pence END),0)::text
           FROM app.supplier_document d
           JOIN LATERAL (SELECT r.document_type,r.net_pence FROM app.supplier_fact_revision r
             WHERE (r.tenant_id,r.job_id,r.document_id)=(d.tenant_id,d.job_id,d.id)
             ORDER BY r.revision DESC LIMIT 1) f ON true
           WHERE d.tenant_id=j.tenant_id AND d.job_id=j.id AND d.status='ready'
           AND NOT EXISTS (SELECT 1 FROM app.supplier_bill_supersession s
             JOIN app.supplier_fact_revision original ON
               (original.tenant_id,original.job_id,original.id)=(s.tenant_id,s.job_id,s.original_fact_revision_id)
             JOIN app.supplier_fact_revision replacement ON
               (replacement.tenant_id,replacement.job_id,replacement.id)=(s.tenant_id,s.job_id,s.replacement_fact_revision_id)
             WHERE replacement.document_id<>original.document_id AND (s.tenant_id,s.job_id,original.document_id)=(d.tenant_id,d.job_id,d.id))) costs
        FROM app.job j JOIN practice_owned_job owned ON owned.id=j.id
        LEFT JOIN (app.quote_document_version q JOIN app.quote_acceptance qa
            ON (qa.tenant_id,qa.job_id,qa.document_id)=(q.tenant_id,q.job_id,q.id))
          ON (q.tenant_id,q.job_id,q.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
        LEFT JOIN app.v2_material_seed s ON (s.tenant_id,s.job_id,s.quote_revision_id)=(q.tenant_id,q.job_id,q.quote_revision_id)
        WHERE j.tenant_id=$1 AND j.id=$2`, [context.tenantId, jobId, actor.digest]);
      const row = result.rows[0];
      if (!row) throw new PracticeAccessError("NOT_FOUND");
      // Q129 (DF-4): the current plan's assigned crew-days at the firm's own day-rates, in the same snapshot. Read only
      // after the owner check above, so crew and customers never reach a rate. No plan, or no dated crew, adds nothing.
      const plan = await new WorkPlanRepository(this.pool).readCurrentIn(db.$client, context.tenantId, jobId);
      const tasks = plan?.tasks ?? [];
      const crew = [...new Set(tasks.flatMap(task => task.assigneeRef && task.scheduledDate ? [task.assigneeRef.toLowerCase()] : []))];
      const labour = v2ExpectedLabour(tasks, await currentCrewDayRates(db.$client, crew));
      const materials = row.materials_uncosted === null || row.materials_priced === null ? undefined
        : { costPence: BigInt(row.materials_cost ?? "0"), pricedLines: row.materials_priced, uncostedLines: row.materials_uncosted };
      return v2JobProfit(row.quoted, row.extras, row.costs, labour, materials);
    });
  }
}
