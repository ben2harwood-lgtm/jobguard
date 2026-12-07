// V2-F7 (Q125): daywork sheets. A builder records one day's hours and materials on a live job. Each saved version
// is the next priced revision of the sheet's own extra, written through main's variation path (insertVariationProposal,
// insertPricedVariation), with the sheet version's hash as the revision's content hash. The customer approves that
// exact revision through Q99's customer-authenticated extra approval; 2199 refuses a builder's own approval, a
// revision of the extra that is not a sheet version, and any version that doesn't describe its revision to the penny.
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { dayworkCanonical, dayworkCommandV1, dayworkDescription, priceDaywork, priceVariation, type DayworkCommand,
  type PricedDaywork, type VariationProposal, type VariationRevision } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { rethrowJobWorkState } from "./job-work-state-sources.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";
import { VariationRevisionConflict, insertPricedVariation, insertVariationProposal } from "./variation-repository.js";

export class DayworkError extends Error {
  constructor(readonly code: "DAYWORK_INVALID" | "DAYWORK_EDITOR_REQUIRED" | "DAYWORK_NOT_FOUND" | "DAYWORK_VERSION_CONFLICT"
    | "DAYWORK_CLOSED" | "DAYWORK_COMMAND_CONFLICT" | "DAYWORK_JOB_NOT_LIVE") { super(code); }
}

export type DayworkVersion = { version: number; revisionId: string; workDate: string; labour: PricedDaywork["labour"];
  materials: PricedDaywork["materials"]; note: string | null; labourPence: number; materialsPence: number; totalPence: number;
  contentHash: string; createdAt: string };
export type DayworkSheetView = { id: string; workDate: string; variationId: string;
  state: "waiting_for_customer" | "approved_by_customer" | "rejected"; approvedVersion: number | null;
  current: DayworkVersion; versions: number };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const unit = "daywork sheet";

export class DayworkRepository {
  constructor(private readonly pool: Pool) {}

  async list(context: VerifiedTenantContext, jobId: string): Promise<DayworkSheetView[]> {
    return withTenant(this.pool, context, async ({ $client }) => (await $client.query<DayworkSheetView>(`
      SELECT s.id, s.work_date::text AS "workDate", s.variation_id AS "variationId",
        CASE WHEN a.id IS NOT NULL THEN 'approved_by_customer' WHEN x.id IS NOT NULL THEN 'rejected' ELSE 'waiting_for_customer' END AS state,
        (SELECT w.version FROM app.v2_daywork_sheet_version w WHERE (w.tenant_id, w.revision_id) = (a.tenant_id, a.revision_id)) AS "approvedVersion",
        jsonb_build_object('version', c.version, 'revisionId', c.revision_id, 'workDate', c.work_date::text, 'labour', c.labour,
          'materials', c.materials, 'note', c.note, 'labourPence', c.labour_pence, 'materialsPence', c.materials_pence,
          'totalPence', c.total_pence, 'contentHash', c.content_hash, 'createdAt', c.created_at) AS current,
        c.version AS versions
      FROM app.v2_daywork_sheet s
      JOIN LATERAL (SELECT * FROM app.v2_daywork_sheet_version v WHERE (v.tenant_id, v.sheet_id) = (s.tenant_id, s.id)
        ORDER BY v.version DESC LIMIT 1) c ON true
      LEFT JOIN app.variation_approval a ON (a.tenant_id, a.job_id, a.variation_id) = (s.tenant_id, s.job_id, s.variation_id)
      LEFT JOIN app.variation_rejection x ON (x.tenant_id, x.job_id, x.variation_id) = (s.tenant_id, s.job_id, s.variation_id)
      WHERE (s.tenant_id, s.job_id) = ($1, $2) ORDER BY s.work_date DESC, s.created_at DESC`, [context.tenantId, jobId])).rows
      .map(row => ({ ...row, current: { ...row.current, labourPence: Number(row.current.labourPence),
        materialsPence: Number(row.current.materialsPence), totalPence: Number(row.current.totalPence) } })));
  }

  /** practiceMembershipId confirms the extra's price, as every practice extra is; the editor is who saved the sheet. */
  async command(context: VerifiedTenantContext, jobId: string, sessionId: string, practiceMembershipId: string, raw: unknown) {
    const parsed = dayworkCommandV1.safeParse(raw);
    if (!parsed.success) throw new DayworkError("DAYWORK_INVALID");
    const command: DayworkCommand = parsed.data;
    let priced: PricedDaywork;
    try { priced = priceDaywork(command.sheet); } catch { throw new DayworkError("DAYWORK_INVALID"); }
    const digest = sha256(JSON.stringify(command));
    const result = await withTenant(this.pool, context, async database => {
      const client = database.$client;
      const actor = await this.editor(client, sessionId);
      const { rows: [prior] } = await client.query<{ sheetId: string; version: number; jobId: string; digest: string }>(`
        SELECT sheet_id AS "sheetId", version, job_id AS "jobId", request_digest AS digest FROM app.v2_daywork_sheet_version
        WHERE (tenant_id, command_id) = ($1, $2)`, [context.tenantId, command.commandId]);
      if (prior) {
        if (prior.jobId !== jobId || prior.digest !== digest) throw new DayworkError("DAYWORK_COMMAND_CONFLICT");
        return { sheetId: prior.sheetId, version: prior.version, replayed: true };
      }
      const { rows: [job] } = await client.query<{ status: string }>("SELECT status FROM app.job WHERE (tenant_id, id) = ($1, $2)",
        [context.tenantId, jobId]);
      if (!job) throw new DayworkError("DAYWORK_NOT_FOUND");
      if (job.status !== "live") throw new DayworkError("DAYWORK_JOB_NOT_LIVE");
      const sheetId = command.action === "create" ? command.commandId : command.sheetId;
      let version: number, variationId: string, previous: { id: string; revision: number } | null, proposal: VariationProposal;
      if (command.action === "create") {
        version = 1; variationId = randomUUID(); previous = null;
        proposal = { version: "variation-proposal.v1", id: variationId, jobId, scopeItemId: randomUUID(), existingScopeItemId: null,
          lineageParentScopeItemId: null, captureKind: "text", captureText: `Daywork sheet for ${priced.workDate}`,
          description: `Daywork ${priced.workDate}`, suggestion: null };
        await insertVariationProposal(database, context.tenantId, proposal);
        await client.query(`INSERT INTO app.v2_daywork_sheet (tenant_id, firm_key, job_id, id, variation_id, work_date, created_by)
          VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6)`, [context.tenantId, jobId, sheetId, variationId, priced.workDate, actor]);
      } else {
        const { rows: [sheet] } = await client.query<{ variationId: string; workDate: string; scopeItemId: string; state: string;
          current: string | null; revision: number | null; latest: number; closed: boolean }>(`
          SELECT s.variation_id AS "variationId", s.work_date::text AS "workDate", v.scope_item_id AS "scopeItemId", v.state,
            v.current_revision_id AS current, r.revision,
            (SELECT max(w.version) FROM app.v2_daywork_sheet_version w WHERE (w.tenant_id, w.sheet_id) = (s.tenant_id, s.id)) AS latest,
            EXISTS (SELECT FROM app.variation_approval a WHERE (a.tenant_id, a.job_id, a.variation_id) = (s.tenant_id, s.job_id, s.variation_id))
              OR EXISTS (SELECT FROM app.variation_rejection x WHERE (x.tenant_id, x.job_id, x.variation_id) = (s.tenant_id, s.job_id, s.variation_id)) AS closed
          FROM app.v2_daywork_sheet s JOIN app.variation v ON (v.tenant_id, v.job_id, v.id) = (s.tenant_id, s.job_id, s.variation_id)
          LEFT JOIN app.variation_revision r ON (r.tenant_id, r.id) = (v.tenant_id, v.current_revision_id)
          WHERE (s.tenant_id, s.job_id, s.id) = ($1, $2, $3) FOR UPDATE OF v`, [context.tenantId, jobId, sheetId]);
        if (!sheet) throw new DayworkError("DAYWORK_NOT_FOUND");
        if (sheet.closed || sheet.state !== "priced") throw new DayworkError("DAYWORK_CLOSED");
        if (sheet.latest !== command.expectedVersion || sheet.revision !== sheet.latest || !sheet.current) {
          throw new DayworkError("DAYWORK_VERSION_CONFLICT");
        }
        // One sheet is one day: a new version keeps the sheet's date.
        if (priced.workDate !== sheet.workDate) throw new DayworkError("DAYWORK_INVALID");
        version = sheet.latest + 1; variationId = sheet.variationId; previous = { id: sheet.current, revision: sheet.revision };
        proposal = { version: "variation-proposal.v1", id: variationId, jobId, scopeItemId: sheet.scopeItemId, existingScopeItemId: null,
          lineageParentScopeItemId: null, captureKind: "text", captureText: `Daywork sheet for ${priced.workDate}`,
          description: `Daywork ${priced.workDate}`, suggestion: null };
      }
      const contentHash = sha256(dayworkCanonical(sheetId, version, priced));
      const revisionId = randomUUID();
      const revision = priceVariation({ id: revisionId, variationId, previous: previous as VariationRevision | null, proposal,
        description: dayworkDescription(version, priced), contentHash,
        confirmed: { quantity: "1", unit, unitRatePence: priced.totalPence, direction: "addition", confirmedByMembershipId: practiceMembershipId,
          rateProvenance: { kind: "human_entered", sourceRef: `v2-daywork://${sheetId}/${version}`, sourceHash: contentHash,
            rateVersion: "v2-daywork-sheet.v1" } } });
      if (revision.signedDeltaPence !== priced.totalPence) throw new DayworkError("DAYWORK_INVALID");
      await insertPricedVariation(database, context.tenantId, revision);
      await client.query(`INSERT INTO app.v2_daywork_sheet_version (tenant_id, firm_key, job_id, sheet_id, version, revision_id, command_id,
          request_digest, work_date, labour, materials, note, labour_pence, materials_pence, total_pence, content_hash, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16)`,
      [context.tenantId, jobId, sheetId, version, revisionId, command.commandId, digest, priced.workDate, JSON.stringify(priced.labour),
        JSON.stringify(priced.materials), priced.note, priced.labourPence, priced.materialsPence, priced.totalPence, contentHash, actor]);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
        eventType: "v2.daywork.saved", subjectType: "job", subjectRef: jobId,
        payload: { references: { sheetId, variationId, revisionId, sheetVersion: String(version), totalPence: String(priced.totalPence) },
          hashes: { content: contentHash, request: digest }, classifications: { action: "commercial" } } }]);
      return { sheetId, version, replayed: false };
    }).catch(rethrowJobWorkState).catch(error => {
      if (error instanceof DayworkError) throw error;
      if (error instanceof VariationRevisionConflict) throw new DayworkError("DAYWORK_VERSION_CONFLICT");
      if (error instanceof Error && error.message === "ACTIVATION_REQUIRED") throw new DayworkError("DAYWORK_JOB_NOT_LIVE");
      if ((error as { code?: string })?.code === "23505") throw new DayworkError("DAYWORK_VERSION_CONFLICT");
      throw error;
    });
    const sheet = (await this.list(context, jobId)).find(item => item.id === result.sheetId);
    if (!sheet) throw new DayworkError("DAYWORK_NOT_FOUND");
    return { ...sheet, replayed: result.replayed };
  }

  private async editor(client: PoolClient, sessionId: string) {
    const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [sha256(sessionId)]);
    if (!editor?.id) throw new DayworkError("DAYWORK_EDITOR_REQUIRED");
    return editor.id;
  }
}
