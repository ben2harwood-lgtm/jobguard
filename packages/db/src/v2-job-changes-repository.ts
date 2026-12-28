import type { Pool, PoolClient } from "pg";
import { jobChanges, type ChangeSources, type JobChanges } from "@jobguard/core";
import { PracticeAccessError, practiceOwnedJobsSql } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

// As in the receipt allocation repository, select isolation before withTenant
// binds the request. V2 linked-owner checks take FOR SHARE locks.
function snapshotPool(pool: Pool): Pool {
  return { connect: async () => {
    const client = await pool.connect();
    return {
      query: (sql: string, values?: unknown[]) =>
        client.query(sql === "BEGIN" ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : sql, values),
      release: () => client.release(),
    };
  } } as unknown as Pool;
}

export async function readJobChanges(pool: Pool, context: VerifiedTenantContext, jobId: string,
  digest: string, credential: string): Promise<JobChanges> {
  return withTenant(snapshotPool(pool), context, async ({ $client: client }) => {
    const key = [context.tenantId, jobId];
    const { rows: [job] } = await client.query<{ acceptedId: string | null; accepted: ChangeSources["accepted"] | null }>(`
      ${practiceOwnedJobsSql()}
      SELECT j.accepted_quote_version_id AS "acceptedId", CASE WHEN q.id IS NOT NULL THEN json_build_object(
        'documentId',q.id,'revisionId',q.quote_revision_id,'documentVersion',q.document_version,
        'contentHash',q.content_hash,'netPence',q.snapshot->'netPence','taxPence',q.snapshot->'taxPence',
        'lines',q.snapshot->'lines') END AS accepted
      FROM app.job j JOIN practice_owned_job owned ON owned.id=j.id
      LEFT JOIN (app.quote_document_version q JOIN app.quote_acceptance a
        ON (a.tenant_id,a.job_id,a.document_id,a.document_version,a.document_hash)
         = (q.tenant_id,q.job_id,q.id,q.document_version,q.content_hash))
        ON (q.tenant_id,q.job_id,q.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
      WHERE (j.tenant_id,j.id)=($1,$2) AND app.v2_work_plan_editor($4) IS NOT NULL`, [...key, digest, credential]);
    if (!job) throw new PracticeAccessError("NOT_FOUND");
    if (!job.accepted) return { version: "job-changes.v1", jobId, state: job.acceptedId ? "held" : "awaiting_acceptance" };

    // A newer draft supersedes a previous bill. Only the invoice for this exact
    // revision can supply a number, payments or credits.
    const { rows: [bill] } = await client.query<NonNullable<ChangeSources["bill"]>>(`
      SELECT r.id AS "revisionId", r.source_hash AS "sourceHash", r.baseline_quote_version_id AS "baselineId",
        r.net_pence AS net, r.tax_pence AS vat, i.id AS "invoiceId", i.invoice_number AS "invoiceNumber",
        i.net_pence AS "invoiceNet", i.tax_pence AS "invoiceVat", i.source_hash AS "invoiceHash"
      FROM app.final_account_revision r
      JOIN app.final_account_draft d ON (d.tenant_id,d.job_id,d.id)=(r.tenant_id,r.job_id,r.final_account_draft_id)
      LEFT JOIN app.customer_invoice i ON (i.tenant_id,i.job_id,i.final_account_revision_id)=(r.tenant_id,r.job_id,r.id)
      WHERE (r.tenant_id,r.job_id)=($1,$2) AND (d.current_revision_id=r.id OR i.id IS NOT NULL)
      ORDER BY r.revision DESC LIMIT 1`, key);
    const revision = bill?.revisionId ?? null;
    const { rows: lines } = await client.query<ChangeSources["lines"][number]>(`
      SELECT l.line_kind AS kind, l.scope_item_id AS "scopeId", l.source_id AS "sourceId",
        CASE WHEN l.line_kind='baseline' THEN q.quote_revision_id ELSE l.commercial_revision_id END AS "revisionId",
        l.approval_id AS "approvalId", l.net_pence AS net
      FROM app.final_account_line l LEFT JOIN app.quote_line q
        ON (q.tenant_id,q.job_id,q.id,q.scope_item_id,q.quote_revision_id)
         =(l.tenant_id,l.job_id,l.source_id,l.scope_item_id,l.commercial_revision_id) AND q.included
      WHERE (l.tenant_id,l.job_id,l.final_account_revision_id)=($1,$2,$3)
      ORDER BY l.ordinal`, [...key, revision]);
    const variations = await readVariations(client, key, job.accepted.revisionId, revision);
    const settlement = await readSettlement(client, key, job.accepted.revisionId, bill?.invoiceId ?? null);
    return jobChanges({ jobId, accepted: job.accepted, bill: bill ?? null, lines, variations, ...settlement });
  });
}

// A later proposal may coexist with the billed revision. Never replace the
// billed amount with a variation's current price, or infer requester from approver.
async function readVariations(client: PoolClient, key: string[], quoteId: string, accountId: string | null) {
  const { rows } = await client.query<ChangeSources["variations"][number]>(`
    SELECT v.id AS "variationId", v.scope_item_id AS "scopeItemId", coalesce(r.description,v.description) AS description,
      v.origin, v.existing_scope_item_id IS NOT NULL AS existing,
      v.lineage_parent_scope_item_id IS NOT NULL AS "hasParent",
      coalesce((q.unit,q.unit_rate_pence)=(r.unit,r.unit_rate_pence),false) AS "sameRate",
      r.id AS "revisionId", r.content_hash AS "revisionHash", r.signed_delta_pence AS amount, a.id AS "approvalId",
      (v.state='rejected' AND r.id IS NOT DISTINCT FROM v.current_revision_id) AS declined,
      ARRAY(SELECT c.source_id FROM app.v2_variation_capture c
        WHERE (c.tenant_id,c.job_id,c.variation_id)=(v.tenant_id,v.job_id,v.id)) AS "captureIds",
      ARRAY(SELECT e.id FROM app.evidence_object e
        WHERE (e.tenant_id,e.job_id,e.scope_item_id)=(v.tenant_id,v.job_id,v.scope_item_id)
          AND e.kind='original' AND e.server_verified_at IS NOT NULL
          AND e.evidence_type IN ('site_photo','completion_photo','snag_photo','variation_photo','pre_cover_photo','excavation_photo')
          AND e.content_type IN ('image/png','image/jpeg','image/webp')
          AND NOT EXISTS (SELECT FROM app.evidence_invalidation x WHERE (x.tenant_id,x.evidence_id)=(e.tenant_id,e.id))
        ORDER BY e.id) AS "photoIds"
    FROM app.variation v
    LEFT JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.variation_id,r.scope_item_id)
      =(v.tenant_id,v.job_id,v.id,v.scope_item_id) AND (r.id=v.current_revision_id OR EXISTS (
        SELECT FROM app.final_account_line l WHERE (l.tenant_id,l.job_id,l.final_account_revision_id) = ($1,$2,$4)
          AND l.line_kind='variation' AND l.source_id=r.id))
    LEFT JOIN app.variation_approval a ON (a.tenant_id,a.job_id,a.variation_id,a.revision_id,a.revision,a.content_hash,a.signed_delta_pence)
      =(r.tenant_id,r.job_id,r.variation_id,r.id,r.revision,r.content_hash,r.signed_delta_pence)
    LEFT JOIN app.quote_line q ON (q.tenant_id,q.job_id,q.quote_revision_id,q.scope_item_id)
      =(v.tenant_id,v.job_id,$3,v.existing_scope_item_id) AND q.included
    WHERE (v.tenant_id,v.job_id)=($1,$2)
    ORDER BY v.created_at,v.id,r.revision`, [...key, quoteId, accountId]);
  return rows;
}

async function readSettlement(client: PoolClient, key: string[], quoteId: string, invoiceId: string | null) {
  // Frozen schedule facts are amounts due, not receipts. Reading the schedule
  // application here could itself freeze a stage and append an audit event.
  const { rows: stages } = await client.query<ChangeSources["stages"][number]>(`
    SELECT d.stage_index AS "stageIndex", d.amount_pence AS amount,
      CASE WHEN s.stages->d.stage_index->'trigger'->>'kind'='acceptance' THEN 'deposit' ELSE 'stage' END AS kind
    FROM app.v2_payment_stage_due d JOIN app.v2_payment_schedule s USING (tenant_id,job_id,quote_revision_id)
    WHERE (d.tenant_id,d.job_id,d.quote_revision_id)=($1,$2,$3) ORDER BY d.stage_index`, [...key, quoteId]);
  if (!invoiceId) return { stages, payments: [], credits: [] };
  const { rows: payments } = await client.query<ChangeSources["payments"][number]>(`
    SELECT p.id,p.amount_pence AS amount,to_char(p.paid_on,'YYYY-MM-DD') AS "paidOn",r.id AS "reversalId"
    FROM app.customer_payment p LEFT JOIN app.customer_payment_reversal r
      ON (r.tenant_id,r.job_id,r.payment_id)=(p.tenant_id,p.job_id,p.id)
    WHERE (p.tenant_id,p.job_id,p.invoice_id)=($1,$2,$3) ORDER BY p.paid_on,p.id`, [...key, invoiceId]);
  const { rows: credits } = await client.query<ChangeSources["credits"][number]>(`
    SELECT id,credit_number AS number,net_pence AS net,tax_pence AS vat,-amount_pence AS total
    FROM app.customer_credit_note WHERE (tenant_id,job_id,invoice_id)=($1,$2,$3) ORDER BY created_at,id`, [...key, invoiceId]);
  return { stages, payments, credits };
}
