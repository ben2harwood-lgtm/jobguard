import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";
import { requireLiveJob, WatchdogError } from "./watchdog.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const version = z.number().int().min(0).max(2_147_483_646);
export const taskProgressKinds = ["done", "blocked", "changed"] as const;
export type TaskProgressKind = typeof taskProgressKinds[number];

/**
 * V2-F1: the builder records what happened to a planned task on site. Done needs no note; Blocked and Changed
 * say why. The command names the plan revision the builder saw and the task's progress version.
 */
export const taskProgressCommandV1 = z.strictObject({
  version: z.literal("v2-task-progress-command.v1"),
  commandId: uuid,
  quoteRevisionId: uuid,
  scopeItemId: uuid,
  taskKey: z.string().trim().min(1).max(200).refine(value => !value.includes("\0")),
  expectedVersion: version,
  kind: z.enum(taskProgressKinds),
  note: z.string().trim().max(2000).refine(value => !value.includes("\0")),
}).refine(command => command.kind === "done" || command.note.length > 0);
export type TaskProgressCommand = z.input<typeof taskProgressCommandV1>;
type ParsedCommand = z.output<typeof taskProgressCommandV1>;

export type TaskProgress = {
  commandId: string; quoteRevisionId: string; scopeItemId: string; taskKey: string;
  /** This row's place in the task's chain, from 1. The next command's expectedVersion is the latest version. */
  version: number; kind: TaskProgressKind; note: string; actorMembershipId: string; recordedAt: Date;
};

export class TaskProgressError extends Error {
  constructor(readonly code: "TASK_PROGRESS_INVALID_COMMAND" | "TASK_PROGRESS_EDITOR_REQUIRED" |
    "TASK_PROGRESS_COMMAND_CONFLICT" | "TASK_PROGRESS_VERSION_CONFLICT" | "TASK_PROGRESS_PLAN_CHANGED" |
    "POST_LOCK_WORK_REQUIRES_LINKED_JOB" | "TASK_PROGRESS_JOB_CLOSED" | "TASK_PROGRESS_JOB_NOT_LIVE") {
    super(code);
  }
}

const columns = `command_id AS "commandId", quote_revision_id AS "quoteRevisionId", scope_item_id AS "scopeItemId",
  task_key AS "taskKey", expected_version + 1 AS version, kind, note, actor_membership_id AS "actorMembershipId",
  recorded_at AS "recordedAt"`;

// The exact request (job included), so a replay with any other field, or on another job, conflicts.
const digestOf = (jobId: string, command: ParsedCommand) => createHash("sha256").update(JSON.stringify({
  jobId: jobId.toLowerCase(), quoteRevisionId: command.quoteRevisionId, scopeItemId: command.scopeItemId,
  taskKey: command.taskKey, expectedVersion: command.expectedVersion, kind: command.kind, note: command.note,
})).digest("hex");

export class TaskProgressRepository {
  private readonly plans: WorkPlanRepository;
  constructor(private readonly pool: Pool) {
    this.plans = new WorkPlanRepository(pool);
  }

  /** Every progress row on the job, oldest first. Read only. */
  async read(context: VerifiedTenantContext, jobId: string): Promise<TaskProgress[]> {
    return (await this.view(context, jobId)).progress;
  }

  view(context: VerifiedTenantContext, jobId: string) {
    return withTenant(this.pool, context, async ({ $client }) => {
      const job = await requireJob($client, context.tenantId, jobId);
      const progress = (await $client.query<TaskProgress>(`SELECT ${columns} FROM app.v2_task_progress
        WHERE (tenant_id, job_id) = ($1, $2) ORDER BY scope_item_id, task_key, expected_version`,
      [context.tenantId, jobId])).rows;
      const invoiced = job.status === "invoiced" || job.status === "paid";
      return { progress, closedReason: invoiced ? "invoiced" as const : job.locked ? "locked" as const : null };
    });
  }

  /**
   * The latest progress per task, keyed "scopeItemId/taskKey": Done is true, Blocked is false. Changed, or no
   * record, leaves the task out (unknown). E4's afternoon check reads this as its completion record.
   */
  async completion(context: VerifiedTenantContext, jobId: string): Promise<Record<string, boolean>> {
    const rows = await this.read(context, jobId);
    const latest = new Map<string, TaskProgress>();
    for (const row of rows) latest.set(`${row.scopeItemId}/${row.taskKey}`, row);
    const record: Record<string, boolean> = {};
    for (const [key, row] of latest) if (row.kind !== "changed") record[key] = row.kind === "done";
    return record;
  }

  async record(context: VerifiedTenantContext, jobId: string, sessionId: string, input: TaskProgressCommand) {
    const parsed = taskProgressCommandV1.safeParse(input);
    if (!parsed.success) throw new TaskProgressError("TASK_PROGRESS_INVALID_COMMAND");
    const command = parsed.data;
    const digest = digestOf(jobId, command);
    return withTenant(this.pool, context, async database => {
      const { $client } = database;
      const credential = createHash("sha256").update(sessionId).digest("hex");
      const { rows: [actor] } = await $client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credential]);
      if (!actor?.id) throw new TaskProgressError("TASK_PROGRESS_EDITOR_REQUIRED");
      // CH-2: progress is a site fact, so the job must be live. This is the first business lock (a share lock on the
      // job row, which close and lifecycle changes take for update), and a retry on a job no longer live is refused too.
      await requireLive(database, jobId);
      // Serialise with plan edits and quote saves on the same job, then check the job is this firm's.
      await $client.query("SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR UPDATE", [context.tenantId, jobId]);
      const job = await requireJob($client, context.tenantId, jobId);

      const prior = await this.replay($client, context.tenantId, jobId, command.commandId, actor.id, digest);
      if (prior) return prior;

      // requireLive holds the job FOR SHARE against final-account lock (FOR UPDATE) through commit.
      if (job.locked) throw new TaskProgressError("POST_LOCK_WORK_REQUIRES_LINKED_JOB");
      if (await closed($client, context.tenantId, jobId)) throw new TaskProgressError("TASK_PROGRESS_JOB_CLOSED");
      // The task must be on the current effective plan, at the revision the builder saw.
      if (!await this.plans.hasEffectiveTask($client, [context.tenantId, jobId, command.quoteRevisionId],
        command.scopeItemId, command.taskKey)) {
        throw new TaskProgressError("TASK_PROGRESS_PLAN_CHANGED");
      }
      const task = [context.tenantId, jobId, command.scopeItemId, command.taskKey];
      const { rows: [head] } = await $client.query<{ next: number }>(`SELECT COALESCE(max(expected_version) + 1, 0)::int AS next
        FROM app.v2_task_progress WHERE (tenant_id, job_id, scope_item_id, task_key) = ($1, $2, $3, $4)`, task);
      if (head?.next !== command.expectedVersion) throw new TaskProgressError("TASK_PROGRESS_VERSION_CONFLICT");
      const { rows: [saved] } = await $client.query<TaskProgress>(`INSERT INTO app.v2_task_progress
        (tenant_id, job_id, scope_item_id, task_key, command_id, request_digest, quote_revision_id, expected_version,
          kind, note, actor_membership_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING RETURNING ${columns}`,
      [...task, command.commandId, digest, command.quoteRevisionId, command.expectedVersion, command.kind, command.note, actor.id]);
      if (!saved) {
        // Uniqueness settled a race: an exact concurrent retry replays; anything else lost.
        const raced = await this.replay($client, context.tenantId, jobId, command.commandId, actor.id, digest);
        if (raced) return raced;
        throw new TaskProgressError("TASK_PROGRESS_VERSION_CONFLICT");
      }
      await audit(database, jobId, saved);
      return saved;
    });
  }

  private async replay(client: PoolClient, tenantId: string, jobId: string, commandId: string, actorId: string, digest: string) {
    const { rows: [prior] } = await client.query<TaskProgress & { jobId: string; requestDigest: string }>(`
      SELECT ${columns}, job_id::text AS "jobId", request_digest AS "requestDigest" FROM app.v2_task_progress
      WHERE (tenant_id, command_id) = ($1, $2)`, [tenantId, commandId]);
    if (!prior) return null;
    const { jobId: priorJob, requestDigest, ...progress } = prior;
    if (priorJob !== jobId.toLowerCase() || requestDigest !== digest || progress.actorMembershipId !== actorId) {
      throw new TaskProgressError("TASK_PROGRESS_COMMAND_CONFLICT");
    }
    return progress;
  }
}

async function requireLive(database: TenantTransaction, jobId: string) {
  try {
    await requireLiveJob(database, jobId);
  } catch (error) {
    if (error instanceof WatchdogError && error.code === "JOB_NOT_LIVE") throw new TaskProgressError("TASK_PROGRESS_JOB_NOT_LIVE");
    if (error instanceof WatchdogError && error.code === "JOB_NOT_FOUND") throw new PracticeAccessError("NOT_FOUND");
    throw error;
  }
}

async function requireJob(client: PoolClient, tenantId: string, jobId: string) {
  const { rows: [job] } = await client.query<{ status: string; locked: boolean }>(`SELECT j.status,
    EXISTS (SELECT FROM app.final_account_lock l WHERE (l.tenant_id, l.job_id) = (j.tenant_id, j.id)) AS locked
    FROM app.job j WHERE (j.tenant_id, j.id) = ($1, $2)`, [tenantId, jobId]);
  if (!job) throw new PracticeAccessError("NOT_FOUND");
  return job;
}

// A job whose latest closed/reopened event is a closure takes no new site observations (as v2-plan-clashes reads it).
async function closed(client: PoolClient, tenantId: string, jobId: string) {
  const { rows: [row] } = await client.query<{ kind: string }>(`SELECT w.kind FROM app.job_work_state_event w
    WHERE (w.tenant_id, w.job_id) = ($1, $2) AND w.kind IN ('closed', 'reopened') ORDER BY w.sequence DESC LIMIT 1`,
  [tenantId, jobId]);
  return row?.kind === "closed";
}

// References and hashes only: the note never enters the chain in clear.
function audit(database: TenantTransaction, jobId: string, saved: TaskProgress) {
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${saved.actorMembershipId}`,
    eventType: `v2_task_progress.${saved.kind}`, subjectType: "job", subjectRef: jobId.toLowerCase(),
    payload: { references: { commandId: saved.commandId, quoteRevisionId: saved.quoteRevisionId,
      scopeItemId: saved.scopeItemId, progressVersion: String(saved.version) },
    hashes: { taskKey: sha(saved.taskKey), note: sha(saved.note) }, classifications: { action: "operational" } } }]);
}
