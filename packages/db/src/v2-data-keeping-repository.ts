import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { BACKUP_KEEP_DAYS, DATA_KEEPING_SCHEDULE, SUB_PROCESSORS, keepPeriodOver, keepUntil, type ContractForm } from "@jobguard/core";
import { exportText, withoutSecrets } from "./v2-export-values.js";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

// V2-DF-12: how long a job's records and saved spoken words are kept, the deed choice that sets it, the
// job's export, and erasing the saved words once the keep period is over.

const uuid = z.uuid().transform(value => value.toLowerCase());

export const dataKeepingCommandV1 = z.discriminatedUnion("action", [
  z.strictObject({ version: z.literal("v2-data-keeping-command.v1"), action: z.literal("set_contract_form"),
    commandId: uuid, contractForm: z.enum(["simple", "deed"]) }),
  z.strictObject({ version: z.literal("v2-data-keeping-command.v1"), action: z.literal("erase_saved_words"),
    commandId: uuid }),
]);
export type DataKeepingCommand = z.input<typeof dataKeepingCommandV1>;

export type DataKeepingErrorCode = "KEEPING_INVALID_COMMAND" | "KEEPING_EDITOR_REQUIRED" | "KEEPING_COMMAND_CONFLICT" |
  "KEEPING_JOB_NOT_ENDED" | "KEEPING_PERIOD_NOT_OVER" | "KEEPING_NOTHING_TO_ERASE" | "KEEPING_SOURCE_SHARED" |
  "KEEPING_DEED_LOCKED" | "KEEPING_EXPORT_TOO_LARGE";

/** A job's saved-words sources, for the query's $1 tenant and $2 job: its quote proposals' sources and (Q144, 2247) the
 * words said for its extras. source_version is null for an extra's source, which has only one version. */
const JOB_SOURCES = `SELECT p.tenant_id, p.source_id, p.source_version FROM app.job_record_proposal p WHERE (p.tenant_id, p.job_id) = ($1, $2)
  UNION SELECT c.tenant_id, c.source_id, NULL::integer FROM app.v2_variation_capture c WHERE (c.tenant_id, c.job_id) = ($1, $2)`;

export class DataKeepingError extends Error {
  constructor(readonly code: DataKeepingErrorCode) { super(code); }
}

export type DataKeepingStatus = {
  version: "v2-data-keeping.v1";
  jobId: string;
  contractForm: ContractForm;
  // False until the builder answers the deed question; the job is then kept as a simple contract.
  contractFormChosen: boolean;
  // The London date the job ended (finished on site or closed, with no cancelled finish, resume or reopen since), or null.
  endedOn: string | null;
  keepUntil: string | null;
  today: string;
  periodOver: boolean;
  savedWords: { sources: number; erased: number; erasedAt: string | null };
  schedule: typeof DATA_KEEPING_SCHEDULE;
  subProcessors: typeof SUB_PROCESSORS;
  backupKeepDays: number;
};

export type DataKeepingReceipt =
  | { action: "set_contract_form"; commandId: string; contractForm: ContractForm; recordedAt: Date }
  | { action: "erase_saved_words"; commandId: string; erased: number; erasedAt: Date };

export type JobDataExport = {
  version: "v2-job-data-export.v1";
  jobId: string;
  exportedAt: string;
  keeping: DataKeepingStatus;
  savedWords: Array<{ sourceId: string; kind: string; createdAt: string; sha256: string; text: string | null; erasedAt: string | null }>;
  // Every job-bound table the firm can read, by name, with the job's rows (secrets left out).
  records: Record<string, unknown[]>;
  // Tables the export could not read, so a reader knows the export is not complete for them.
  notIncluded: string[];
  // Retained for v1 readers. Oversized downloads now fail as a whole.
  truncated: string[];
};

const ROWS_PER_TABLE = 5000;
const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const lockKey = (tenantId: string, jobId: string) => `${tenantId}:keeping:${jobId}`;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

// A database refusal raised by 2238's check, as a typed error; anything else is rethrown as it is.
function keepingFailure(error: unknown): never {
  const message = error instanceof Error ? error.message : "";
  if (message === "KEEPING_JOB_NOT_ENDED" || message === "KEEPING_PERIOD_NOT_OVER" || message === "KEEPING_SOURCE_SHARED") {
    throw new DataKeepingError(message);
  }
  throw error;
}

export class DataKeepingRepository {
  constructor(private readonly pool: Pool) {}

  status(context: VerifiedTenantContext, jobId: string): Promise<DataKeepingStatus> {
    return withTenant(this.pool, context, ({ $client }) => this.statusIn($client, context.tenantId, jobId));
  }

  command(context: VerifiedTenantContext, jobId: string, sessionId: string, input: DataKeepingCommand): Promise<DataKeepingReceipt> {
    const parsed = dataKeepingCommandV1.safeParse(input);
    if (!parsed.success) throw new DataKeepingError("KEEPING_INVALID_COMMAND");
    const command = parsed.data;
    const digest = createHash("sha256").update(JSON.stringify(canonical({ jobId, command }))).digest("hex");
    return withTenant(this.pool, context, async database => {
      const { $client } = database;
      const actor = await this.editor($client, sessionId);
      const prior = await this.replay($client, context.tenantId, command, actor, digest);
      if (prior) return prior;
      await $client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2215))", [lockKey(context.tenantId, jobId)]);
      // An exact retry that committed while this one waited for the lock.
      const raced = await this.replay($client, context.tenantId, command, actor, digest);
      if (raced) return raced;
      if (command.action === "set_contract_form") {
        // Once the job has ended (now or before a reopen), a deed answer can't be shortened (2238 keeps it).
        const { rows: [locked] } = await $client.query<{ locked: boolean }>(`
          SELECT t.contract_form = 'deed' AND EXISTS (SELECT FROM app.job_work_state_event e
            WHERE (e.tenant_id, e.job_id) = ($1, $2) AND e.kind IN ('finished_on_site', 'closed')) AS locked
          FROM app.v2_job_keeping_terms($1, $2) t
        `, [context.tenantId, jobId]);
        if (locked!.locked && command.contractForm === "simple") throw new DataKeepingError("KEEPING_DEED_LOCKED");
        const { rows: [saved] } = await $client.query<{ recordedAt: Date }>(`
          INSERT INTO app.v2_job_keeping (tenant_id, job_id, command_id, request_digest, contract_form, actor_membership_id)
          VALUES ($1, $2, $3, $4, $5, $6) RETURNING recorded_at AS "recordedAt"
        `, [context.tenantId, jobId, command.commandId, digest, command.contractForm, actor]);
        await this.audit(database, jobId, actor, "v2_job_keeping.contract_form", digest,
          { commandId: command.commandId, contractForm: command.contractForm });
        return { action: command.action, commandId: command.commandId, contractForm: command.contractForm, recordedAt: saved!.recordedAt };
      }
      const { rows: sources } = await $client.query<{ sourceId: string }>(`
        SELECT DISTINCT p.source_id AS "sourceId" FROM (${JOB_SOURCES}) p
        WHERE NOT EXISTS (SELECT FROM app.v2_saved_words_erasure e
          WHERE (e.tenant_id, e.source_id) = (p.tenant_id, p.source_id))
        ORDER BY 1
      `, [context.tenantId, jobId]);
      if (!sources.length) throw new DataKeepingError("KEEPING_NOTHING_TO_ERASE");
      let erasedAt: Date | undefined;
      try {
        for (const { sourceId } of sources) {
          const { rows: [row] } = await $client.query<{ erasedAt: Date }>(`
            INSERT INTO app.v2_saved_words_erasure (tenant_id, job_id, source_id, command_id, request_digest, actor_membership_id,
              job_ended_at, contract_form, keep_until)
            VALUES ($1, $2, $3, $4, $5, $6, 'epoch', 'simple', 'epoch') RETURNING erased_at AS "erasedAt"
          `, [context.tenantId, jobId, sourceId, command.commandId, digest, actor]);
          erasedAt ??= row!.erasedAt;
        }
      } catch (error) { keepingFailure(error); }
      // References and a count only: no saved words enter the chain.
      await this.audit(database, jobId, actor, "v2_saved_words.erase", digest,
        { commandId: command.commandId, sources: String(sources.length) });
      return { action: command.action, commandId: command.commandId, erased: sources.length, erasedAt: erasedAt! };
    });
  }

  exportJob(context: VerifiedTenantContext, jobId: string, sessionId: string): Promise<JobDataExport> {
    return withTenant(this.pool, context, async database => {
      const { $client } = database;
      const actor = await this.editor($client, sessionId);
      const keeping = await this.statusIn($client, context.tenantId, jobId);
      // Bound the data crossing from Postgres as well as the final UTF-8 download. An oversized
      // table must fail the export, never fall through the unreadable-table savepoint.
      let remaining = MAX_EXPORT_BYTES;
      async function readRows<T>(sql: string): Promise<T[]> {
        const { rows } = await $client.query<{ item: T | null }>(`
          SELECT CASE WHEN sum(octet_length(to_jsonb(x)::text)) OVER () <= $3 THEN to_jsonb(x) END AS item
          FROM (${sql} LIMIT ${ROWS_PER_TABLE + 1}) x`, [context.tenantId, jobId, remaining]);
        if (rows.length > ROWS_PER_TABLE || rows[0]?.item === null) throw new DataKeepingError("KEEPING_EXPORT_TOO_LARGE");
        const items = rows.map(row => row.item!);
        remaining -= Buffer.byteLength(JSON.stringify(items));
        return items;
      }
      const words = await readRows<JobDataExport["savedWords"][number]>(`
        SELECT DISTINCT ON (s.id) s.id AS "sourceId",
          CASE WHEN s.kind='audio' AND s.acquisition_metadata->>'contractVersion'='hosted_transcript_v1'
            THEN 'hosted_transcript' ELSE s.kind END AS kind, s.created_at AS "createdAt", s.sha256,
          CASE WHEN e.source_id IS NULL AND s.kind <> 'deepgram_transcript' THEN s.content_text END AS text, e.erased_at AS "erasedAt"
        FROM (${JOB_SOURCES}) p
        JOIN app.capture_source s ON (s.tenant_id, s.id) = (p.tenant_id, p.source_id)
          AND (p.source_version IS NULL OR s.source_version = p.source_version)
        LEFT JOIN app.v2_saved_words_erasure e ON (e.tenant_id, e.source_id) = (s.tenant_id, s.id)
        ORDER BY s.id
      `);
      // Every table with a tenant and a job column that runtime may read, so a table added later is exported too.
      const { rows: tables } = await $client.query<{ name: string }>(`
        SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
          AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'job_id' AND NOT a.attisdropped)
          AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
          AND has_table_privilege(current_user, c.oid, 'SELECT')
        ORDER BY c.relname
      `);
      const records: JobDataExport["records"] = {}, notIncluded: string[] = [];
      records.job = (await readRows("SELECT * FROM app.job WHERE (tenant_id, id) = ($1, $2)")).map(withoutSecrets);
      for (const { name } of tables) {
        await $client.query("SAVEPOINT v2_job_export");
        let rows: unknown[];
        try {
          rows = await readRows(`SELECT * FROM app.${quoteIdent(name)} WHERE tenant_id = $1 AND job_id = $2`);
        } catch (error) {
          if (error instanceof DataKeepingError) throw error;
          await $client.query("ROLLBACK TO SAVEPOINT v2_job_export");
          notIncluded.push(name);
          rows = [];
        }
        await $client.query("RELEASE SAVEPOINT v2_job_export");
        if (rows.length) records[name] = rows.map(withoutSecrets);
      }
      const exportedAt = new Date().toISOString();
      const data: JobDataExport = { version: "v2-job-data-export.v1", jobId, exportedAt, keeping,
        savedWords: words.map(word => ({ ...word, text: word.text === null ? null : exportText(word.text),
          createdAt: new Date(word.createdAt).toISOString(), erasedAt: word.erasedAt ? new Date(word.erasedAt).toISOString() : null })),
        records, notIncluded, truncated: [] };
      if (Buffer.byteLength(JSON.stringify(data)) > MAX_EXPORT_BYTES) throw new DataKeepingError("KEEPING_EXPORT_TOO_LARGE");
      const rowCount = Object.values(records).reduce((sum, rows) => sum + rows.length, 0);
      await this.audit(database, jobId, actor, "v2_job_data.export", createHash("sha256").update(`${jobId}:${exportedAt}`).digest("hex"),
        { tables: String(Object.keys(records).length), rows: String(rowCount), savedWords: String(words.length),
          notIncluded: String(notIncluded.length) });
      return data;
    });
  }

  private async statusIn(client: PoolClient, tenantId: string, jobId: string): Promise<DataKeepingStatus> {
    const { rows: [row] } = await client.query<{
      form: ContractForm; answered: boolean; endedOn: string | null; today: string; sources: number; erased: number; erasedAt: Date | null;
    }>(`
      SELECT t.contract_form AS form, t.answered,
        ((t.ended_at AT TIME ZONE 'Europe/London')::date)::text AS "endedOn",
        ((clock_timestamp() AT TIME ZONE 'Europe/London')::date)::text AS today,
        (SELECT count(DISTINCT p.source_id)::int FROM (${JOB_SOURCES}) p) AS sources,
        (SELECT count(*)::int FROM app.v2_saved_words_erasure e WHERE (e.tenant_id, e.job_id) = ($1, $2)) AS erased,
        (SELECT max(e.erased_at) FROM app.v2_saved_words_erasure e WHERE (e.tenant_id, e.job_id) = ($1, $2)) AS "erasedAt"
      FROM app.v2_job_keeping_terms($1, $2) t
    `, [tenantId, jobId]);
    const form = row!.form;
    const until = row!.endedOn ? keepUntil(row!.endedOn, form) : null;
    return { version: "v2-data-keeping.v1", jobId, contractForm: form, contractFormChosen: row!.answered,
      endedOn: row!.endedOn, keepUntil: until, today: row!.today, periodOver: until !== null && keepPeriodOver(until, row!.today),
      savedWords: { sources: row!.sources, erased: row!.erased, erasedAt: row!.erasedAt ? new Date(row!.erasedAt).toISOString() : null },
      schedule: DATA_KEEPING_SCHEDULE, subProcessors: SUB_PROCESSORS, backupKeepDays: BACKUP_KEEP_DAYS };
  }

  private async editor(client: PoolClient, sessionId: string) {
    const credential = createHash("sha256").update(sessionId).digest("hex");
    const { rows: [actor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credential]);
    if (!actor?.id) throw new DataKeepingError("KEEPING_EDITOR_REQUIRED");
    return actor.id;
  }

  private async replay(client: PoolClient, tenantId: string, command: z.output<typeof dataKeepingCommandV1>, actorId: string,
    digest: string): Promise<DataKeepingReceipt | null> {
    // A command id is unique per tenant across both kinds of command, so one id can't be used for each.
    const { rows } = await client.query<{ kind: string; requestDigest: string; actorId: string; at: Date; form: ContractForm | null }>(`
      SELECT 'set_contract_form' AS kind, request_digest AS "requestDigest", actor_membership_id AS "actorId", recorded_at AS at,
        contract_form AS form FROM app.v2_job_keeping WHERE (tenant_id, command_id) = ($1, $2)
      UNION ALL
      SELECT 'erase_saved_words', request_digest, actor_membership_id, erased_at, NULL
        FROM app.v2_saved_words_erasure WHERE (tenant_id, command_id) = ($1, $2)
      ORDER BY at
    `, [tenantId, command.commandId]);
    if (!rows.length) return null;
    if (rows.some(row => row.kind !== command.action || row.requestDigest !== digest || row.actorId !== actorId)) {
      throw new DataKeepingError("KEEPING_COMMAND_CONFLICT");
    }
    return command.action === "set_contract_form"
      ? { action: command.action, commandId: command.commandId, contractForm: rows[0]!.form!, recordedAt: rows[0]!.at }
      : { action: command.action, commandId: command.commandId, erased: rows.length, erasedAt: rows[0]!.at };
  }

  private audit(database: TenantTransaction, jobId: string, actorId: string, eventType: string, digest: string,
    references: Record<string, string>) {
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actorId}`,
      eventType, subjectType: "job", subjectRef: jobId,
      payload: { references, hashes: { request: digest }, classifications: { action: "operational" } } }]);
  }
}

function quoteIdent(name: string) {
  if (!/^[a-z_][a-z0-9_]*$/u.test(name)) throw new Error("KEEPING_TABLE_NAME_INVALID");
  return `"${name}"`;
}
