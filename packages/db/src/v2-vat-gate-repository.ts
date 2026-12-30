import { createHash, randomUUID } from "node:crypto";
import { normaliseVatNumber, NOT_VAT_REGISTERED, V2_VAT_REFUSALS, v2FeatureMode, v2VatChecklistV1, v2VatGate, type V2VatChecklist, type V2VatRefusal, type V2VatRegistration } from "@jobguard/core";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch, type AuditEventInput } from "./audit.js";
import { v2QuoteTaxTreatment } from "./quote-repository.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

const uuid = z.uuid().transform(value => value.toLowerCase());

/** Q133: the firm's VAT registration. A change is the next revision; registered needs a GB number of 9 or 12 digits. */
export const vatRegistrationV1 = z.strictObject({
  version: z.literal("v2-vat-registration.v1"),
  commandId: uuid,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  registered: z.boolean(),
  vatNumber: z.string().max(40).nullable(),
});
export type VatRegistrationCommand = z.input<typeof vatRegistrationV1>;

export class VatGateError extends Error {
  constructor(readonly code: "VAT_REGISTRATION_INVALID" | "VAT_REGISTRATION_VERSION_CONFLICT" | "VAT_GATE_COMMAND_CONFLICT" |
    "VAT_GATE_EDITOR_REQUIRED" | "VAT_CHECKLIST_INVALID" | V2VatRefusal, readonly reason?: string) {
    super(code);
  }
}

type Registration = NonNullable<V2VatRegistration> & { recordedAt: Date };
/** The answers a job's last issued invoice was given, with whether it carried VAT and its number (deposit, stage, final or extras). */
export type IssuedAnswers = Pick<V2VatChecklist, "customer" | "property" | "energySavingInstall" | "retentionHeld" | "adaptationOrMobilityWork">
  & { registered: boolean; invoiceNumber: string };
const columns = `revision, registered, vat_number AS "vatNumber", recorded_at AS "recordedAt"`;

/**
 * Builder-only (the firm's owner through app.v2_work_plan_editor). Holds the firm's VAT registration, and records the
 * builder's standard-rated answers for each V2 invoice issue command once the gate allows it.
 */
/**
 * The job's VAT mode for its next invoice: the mode of the invoices it already has (2324 keeps them to one), else the
 * mode its accepted quote was priced in (CW-11c), else the firm's own answer. True means net only, without VAT.
 */
export async function v2JobNoVat(client: Pick<PoolClient, "query">, tenantId: string, jobId: string): Promise<boolean> {
  const { rows: [issued] } = await client.query<{ no_vat: boolean }>(`
    SELECT no_vat FROM (
      SELECT s.vat_number IS NULL AS no_vat FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = ($1, $2)
      UNION ALL
      SELECT i.tax_pence = 0 FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id) = ($1, $2) AND i.net_pence >= 3
    ) modes LIMIT 1`, [tenantId, jobId]);
  if (issued) return issued.no_vat;
  return await v2QuoteTaxTreatment(client, jobId) === NOT_VAT_REGISTERED;
}

export class VatGateRepository {
  constructor(private readonly pool: Pool) {}

  async registration(context: VerifiedTenantContext, sessionId: string): Promise<Registration | null> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      return current(client);
    });
  }

  /**
   * G1 walk fault 9: the VAT answers this job's last issued invoice was given (a deposit, a stage or the final one), so
   * the next invoice on the job starts from them instead of asking all over again. Only answers whose issue went
   * through count (a stage invoice under the same command, or main's receipt for a final one); a refused try's answers
   * never do. The builder still sees each answer and can change it before issuing. Null when nothing is issued yet.
   */
  async lastIssuedAnswers(context: VerifiedTenantContext, sessionId: string, jobId: string): Promise<IssuedAnswers | null> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      // Codex Z10 P2: a checklist counts only when its own issue went through for this job: the stage invoice it issued, or
      // the succeeded final (or extras) issue receipt and the invoice it made. The latest is by when the invoice was
      // issued, not when its checklist was recorded, and both kinds carry their invoice number.
      const { rows: [row] } = await client.query<{ answers: V2VatChecklist; vatNumber: string | null; number: string }>(`
        SELECT c.answers, c.vat_number AS "vatNumber", issued.number
        FROM app.v2_invoice_vat_checklist c
        JOIN LATERAL (
          SELECT s.invoice_number AS number, s.created_at AS issued_at FROM app.v2_stage_invoice s
            WHERE (s.tenant_id, s.job_id, s.command_id) = (c.tenant_id, c.job_id, c.issue_command_id)
          UNION ALL
          SELECT i.invoice_number::text, i.created_at FROM app.command_receipt r
            JOIN app.customer_invoice i ON i.tenant_id = r.tenant_id AND i.id::text = r.result->>'invoiceId'
            WHERE (r.tenant_id, r.command_id) = (c.tenant_id, c.issue_command_id)
              AND r.command_type = 'IssueLockBoundInvoice' AND r.status = 'succeeded' AND i.job_id = c.job_id
        ) issued ON true
        WHERE (c.tenant_id, c.job_id) = ($1, $2)
        ORDER BY issued.issued_at DESC, issued.number DESC LIMIT 1`, [context.tenantId, jobId]);
      if (!row) return null;
      const { customer, property, energySavingInstall, retentionHeld, adaptationOrMobilityWork } = row.answers;
      return { customer, property, energySavingInstall, retentionHeld,
        ...(adaptationOrMobilityWork === undefined ? {} : { adaptationOrMobilityWork }), registered: row.vatNumber !== null,
        invoiceNumber: row.number };
    });
  }

  async register(context: VerifiedTenantContext, sessionId: string, input: VatRegistrationCommand): Promise<Registration> {
    const parsed = vatRegistrationV1.safeParse(input);
    if (!parsed.success) throw new VatGateError("VAT_REGISTRATION_INVALID");
    const command = parsed.data;
    const vatNumber = command.vatNumber === null ? null : normaliseVatNumber(command.vatNumber);
    if (command.registered !== (vatNumber !== null) || (command.vatNumber !== null && vatNumber === null)) {
      throw new VatGateError("VAT_REGISTRATION_INVALID");
    }
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.editor(client, sessionId);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_firm_vat_registration:' || app.current_firm_profile_key()))");
      const { rows: [prior] } = await client.query<Registration & { matches: boolean }>(`
        SELECT ${columns}, (revision - 1, registered, vat_number, actor_membership_id)
          IS NOT DISTINCT FROM ($2::int, $3::boolean, $4::text, $5::uuid) AS matches
        FROM app.v2_firm_vat_registration WHERE command_id = $1`,
      [command.commandId, command.expectedRevision, command.registered, vatNumber, editor]);
      if (prior) {
        const { matches, ...saved } = prior;
        if (!matches) throw new VatGateError("VAT_GATE_COMMAND_CONFLICT");
        return saved;
      }
      if (((await current(client))?.revision ?? 0) !== command.expectedRevision) throw new VatGateError("VAT_REGISTRATION_VERSION_CONFLICT");
      const { rows: [saved] } = await client.query<Registration>(`
        INSERT INTO app.v2_firm_vat_registration (tenant_id, firm_key, revision, previous_revision, command_id, registered,
          vat_number, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2::int + 1, nullif($2::int, 0), $3, $4, $5, $6) RETURNING ${columns}`,
      [context.tenantId, command.expectedRevision, command.commandId, command.registered, vatNumber, editor]);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.vat_registration.recorded", subjectType: "firm_profile",
        subjectRef: (await client.query<{ key: string }>("SELECT app.current_firm_profile_key() AS key")).rows[0]!.key,
        payload: {
          references: { commandId: command.commandId, revision: String(saved!.revision), registered: String(saved!.registered) },
          hashes: { vatNumber: createHash("sha256").update(saved!.vatNumber ?? "").digest("hex") },
          classifications: { action: "financial", environment: "operational" },
        } }]);
      return saved!;
    });
  }

  /**
   * The gate for one V2 invoice issue command. Refusals throw with a plain reason and write nothing; an allowed issue
   * stores the answers against the command first, so the issue that follows is always one whose answers are kept.
   * The same command with the same answers replays; with other answers it conflicts. Until the invoice is issued, a
   * replay re-runs the gate against the current registration, so a change since the first try is never skipped.
   */
  async check(context: VerifiedTenantContext, sessionId: string, jobId: string, issueCommandId: string,
    finalAccountRevisionId: string, input: V2VatChecklist, issue: unknown): Promise<{ vatNumber: string | null; registrationRevision: number }> {
    const parsed = v2VatChecklistV1.safeParse(input);
    if (!parsed.success) throw new VatGateError("VAT_CHECKLIST_INVALID");
    const answers = parsed.data;
    // Codex round 3: the whole issue command the answers are for, so a retry under the same id can't change it.
    const issueDigest = createHash("sha256").update(canonical(issue)).digest("hex");
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.editor(client, sessionId);
      const { rows: [account] } = await client.query<{ currency: string; taxPolicyVersion: string }>(`
        SELECT currency, tax_policy_version AS "taxPolicyVersion" FROM app.final_account_revision
        WHERE (tenant_id, job_id, id) = ($1, $2, $3)`, [context.tenantId, jobId, finalAccountRevisionId]);
      if (!account) throw new PracticeAccessError("NOT_FOUND");
      // An issued final invoice replays through main's command receipt, unchanged, whatever the registration says now.
      return this.gateIn(database, editor, context.tenantId, jobId, issueCommandId, account, answers, issueDigest,
        `SELECT 1 FROM app.command_receipt WHERE tenant_id = $1 AND command_id = $2`);
    });
  }

  /**
   * Q149: the same gate inside a caller's transaction (a stage or deposit invoice issue), so the answers and the issue
   * commit together. `issueDigest` binds the whole issue command; `issuedQuery` ($1 tenant, $2 command) finds an invoice
   * already issued for the command.
   */
  async gateIn(database: TenantTransaction, editor: string, tenantId: string, jobId: string, issueCommandId: string,
    account: { currency: string; taxPolicyVersion: string }, input: V2VatChecklist, issueDigest: string, issuedQuery: string,
    options: { deferAudit?: boolean } = {}): Promise<{ vatNumber: string | null; registrationRevision: number; auditEvent?: AuditEventInput }> {
    const parsed = v2VatChecklistV1.safeParse(input);
    if (!parsed.success) throw new VatGateError("VAT_CHECKLIST_INVALID");
    const answers = parsed.data;
    const { $client: client } = database;
    // Two tries of one command at once (a double press, a retry) wait for each other here, so the second sees the
    // first's answers and replays or conflicts, never a duplicate row.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_invoice_vat_checklist:' || $1))", [issueCommandId]);
    const { rows: [prior] } = await client.query<{ jobId: string; answers: V2VatChecklist; vatNumber: string | null; registrationRevision: number;
      issueDigest: string }>(`
      SELECT job_id AS "jobId", answers, vat_number AS "vatNumber", registration_revision AS "registrationRevision",
        issue_digest AS "issueDigest"
      FROM app.v2_invoice_vat_checklist WHERE issue_command_id = $1`, [issueCommandId]);
    if (prior) {
      if (prior.jobId !== jobId || canonical(prior.answers) !== canonical(answers) || prior.issueDigest !== issueDigest) {
        throw new VatGateError("VAT_GATE_COMMAND_CONFLICT");
      }
      const { rowCount: issued } = await client.query(issuedQuery, [tenantId, issueCommandId]);
      if (issued) return { vatNumber: prior.vatNumber, registrationRevision: prior.registrationRevision };
    }
    // Not issued yet (first try, or a retry after a refused issue): the gate runs against the registration as it is now,
    // so a builder who has since recorded "not VAT-registered" or a new number can't issue with the old answers.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('v2_firm_vat_registration:' || app.current_firm_profile_key()))");
    const decision = v2VatGate(await current(client), answers, account, { pilot: v2FeatureMode(process.env) === "pilot" });
    if (!decision.allowed) throw new VatGateError(decision.code, decision.reason);
    // CW-11c: the job keeps the VAT mode its accepted quote was priced in. A builder who registers (or deregisters) after
    // the customer accepted finishes that job in the quote's mode; issuing in the other mode is refused, nothing written.
    // Outside review V11: once the job has an invoice, its invoices set the mode (2324's rule, one mode per job). A job
    // that issued net-only invoices under Q152 before CW-11c (its accepted quote has no "no VAT" mark) finishes net only.
    if ((await v2JobNoVat(client, tenantId, jobId)) !== (decision.vatNumber === null)) {
      throw new VatGateError("JOB_VAT_MODE_CHANGED", V2_VAT_REFUSALS.JOB_VAT_MODE_CHANGED);
    }
    // Codex round 3: the builder's "private customer" answer must match the job's saved customer and paying party.
    // The final issue checks this again inside its own transaction (2308's hold); a stage issue runs this in its own.
    if (!(await privateParties(client, tenantId, jobId))) {
      throw new VatGateError("VAT_BUSINESS_CUSTOMER", V2_VAT_REFUSALS.VAT_BUSINESS_CUSTOMER);
    }
    // The gate passed again with the same answers, so the number shown is still the firm's number: keep the first row.
    if (prior) return { vatNumber: prior.vatNumber, registrationRevision: prior.registrationRevision };
    await client.query(`INSERT INTO app.v2_invoice_vat_checklist (tenant_id, firm_key, job_id, issue_command_id,
      registration_revision, vat_number, answers, issue_digest, actor_membership_id)
      VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7, $8)`,
    [tenantId, jobId, issueCommandId, decision.registrationRevision, decision.vatNumber, JSON.stringify(answers), issueDigest, editor]);
    // A caller that writes its own row under later locks (a stage invoice's number run and job lock) appends this event
    // with its own, after its insert, so every issue takes the audit head last.
    const auditEvent = checklistEvent(editor, jobId, issueCommandId, decision.registrationRevision);
    if (options.deferAudit) return { vatNumber: decision.vatNumber, registrationRevision: decision.registrationRevision, auditEvent };
    await appendAuditBatch(database, [auditEvent]);
    return { vatNumber: decision.vatNumber, registrationRevision: decision.registrationRevision };
  }

  /** The signed-in owner of the bound firm (app.v2_work_plan_editor), or VAT_GATE_EDITOR_REQUIRED. */
  editorIn(client: Pick<PoolClient, "query">, sessionId: string): Promise<string> {
    return this.editor(client, sessionId);
  }

  private async editor(client: Pick<PoolClient, "query">, sessionId: string): Promise<string> {
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const editor = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest])
      .then(result => result.rows[0]?.id ?? null, (error: { code?: string }) => {
        if (error.code === "28000" || error.code === "42501") return null;
        throw error;
      });
    if (!editor) throw new VatGateError("VAT_GATE_EDITOR_REQUIRED");
    return editor;
  }
}

/** The job's saved customer and paying party, as they are now, are both a person (customer.v1 type "person"). */
async function privateParties(client: Pick<PoolClient, "query">, tenantId: string, jobId: string): Promise<boolean> {
  const { rowCount } = await client.query(`SELECT 1 FROM app.job_party_current pc
    JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
    JOIN app.customer_revision c ON (c.tenant_id, c.id) = (b.tenant_id, b.customer_revision_id)
    JOIN app.customer_revision p ON (p.tenant_id, p.id) = (b.tenant_id, b.paying_party_revision_id)
    WHERE (pc.tenant_id, pc.job_id) = ($1, $2) AND c.payload->>'type' = 'person' AND p.payload->>'type' = 'person'`, [tenantId, jobId]);
  return (rowCount ?? 0) > 0;
}

async function current(client: Pick<PoolClient, "query">): Promise<Registration | null> {
  const { rows: [row] } = await client.query<Registration>(`SELECT ${columns} FROM app.v2_firm_vat_registration
    ORDER BY revision DESC LIMIT 1`);
  return row ?? null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function checklistEvent(actor: string, jobId: string, commandId: string, revision: number): AuditEventInput {
  return { id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
    eventType: "v2.vat_checklist.confirmed", subjectType: "job", subjectRef: jobId,
    payload: {
      references: { jobId, issueCommandId: commandId, registrationRevision: String(revision) },
      classifications: { action: "financial", environment: "operational" },
    } };
}
