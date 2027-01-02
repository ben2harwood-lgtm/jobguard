import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { v2FeatureMode } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { assertV2Recipient, captureV2Delivery } from "./v2-local-catcher.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";
import { JobSourceRepository } from "./job-source-repository.js";
import { DiaryShareRepository } from "./v2-diary-share-repository.js";
import { diaryLinesForWeek, fridayCommandV1, fridayContentFromPlan, fridayContentV1, fridayMessage, fridayWeekDates,
  type DiaryShareState, type FridayCommand, type FridaySiteWork, type FridaySnapshot } from "./v2-friday-update.js";

/** What Prepare reads before its transaction: the plan's tasks, the week's site work (CW-05), and the week's diary
 *  notes when any note is marked. */
type PlanInputs = { tasks: Parameters<typeof fridayContentFromPlan>[1]; site: FridaySiteWork;
  entries: readonly { id: string; text: string; evidence: { serverReceivedAt: string } }[] | null };
export class FridayUpdateError extends Error {
  constructor(readonly code: "NOT_FOUND" | "FRIDAY_CONFLICT" | "FRIDAY_STALE" | "FRIDAY_MARKS_CHANGED" | "FRIDAY_CONTACT_REQUIRED" | "FRIDAY_PREPARE_REQUIRED" | "SYNTHETIC_MODE_REQUIRED") { super(code); }
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const columns = `command_id AS "commandId", week::text, sequence, content_version AS "contentVersion", content,
  content_hash::text AS "contentHash", recipient, sent_at::text AS "sentAt", sent_by::text AS "sentBy"`;

export class FridayUpdateRepository {
  constructor(private readonly pool: Pool) {}
  /** Rehearsal (the catcher address) or, CW-47, the V2 pilot (the job's real saved customer; migration 2364 checks it). */
  private mode(): { pilot: boolean } {
    const mode = v2FeatureMode(process.env);
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || mode === null) throw new FridayUpdateError("SYNTHETIC_MODE_REQUIRED");
    return { pilot: mode === "pilot" };
  }
  async read(context: VerifiedTenantContext, jobId: string, week: string) {
    const { pilot } = this.mode(); fridayWeekDates(week);
    return withTenant(this.pool, context, async db => {
      await this.contact(db, context.tenantId, jobId, pilot);
      return this.latest(db, context.tenantId, jobId, week);
    });
  }
  /** `digest` is the practice session digest from the application's PracticeAccess; it is never derived here.
   * With it, "prepare" also offers the week's diary notes the builder marked for the customer. */
  async command(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: FridayCommand, digest?: string) {
    const { pilot } = this.mode();
    const command = fridayCommandV1.parse(raw);
    fridayWeekDates(command.week);
    // Read only: never call c3's open/generate path, which creates plans.
    const prepared = command.action === "prepare" ? await this.planContent(context, jobId, command.week, digest) : null;
    const result = await withTenant(this.pool, context, async db => {
      const client = db.$client;
      const actor = (await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id",
        [createHash("sha256").update(sessionId).digest("hex")])).rows[0]?.id;
      if (!actor) throw new FridayUpdateError("NOT_FOUND");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`friday:${context.tenantId}:${jobId}`]);
      const recipient = await this.contact(db, context.tenantId, jobId, pilot);
      const requestHash = hash({ jobId, actor, command });
      const replay = (await client.query<FridaySnapshot & { requestHash: string }>(`SELECT ${columns}, request_hash::text AS "requestHash"
        FROM app.v2_friday_update WHERE tenant_id=$1 AND command_id=$2`, [context.tenantId, command.commandId])).rows[0];
      if (replay) {
        if (replay.requestHash !== requestHash) throw new FridayUpdateError("FRIDAY_CONFLICT");
        const { requestHash: _requestHash, ...snapshot } = replay;
        return { snapshot, captured: false };
      }
      const prior = await this.latest(db, context.tenantId, jobId, command.week);
      if ((prior?.sequence ?? 0) !== command.expectedVersion) throw new FridayUpdateError("FRIDAY_STALE");
      if (command.action !== "prepare" && !prior) throw new FridayUpdateError("FRIDAY_PREPARE_REQUIRED");
      if (command.action === "send" && (prior!.sentAt || prior!.contentHash !== command.contentHash || prior!.recipient !== recipient))
        throw new FridayUpdateError("FRIDAY_STALE");
      // Outside review BA13-1: in the pilot the update is recorded only to the address the builder confirmed, read under
      // the job's lock (so a customer email changed after the panel opened sends nothing).
      if (command.action === "send" && pilot && (command.expectedRecipient === undefined
        || command.expectedRecipient.toLowerCase() !== recipient.toLowerCase())) throw new FridayUpdateError("FRIDAY_STALE");
      // DV1 pre-review P1: a note unticked after this week's latest Prepare may still be in the draft (an edit does not
      // re-read the marks), so it is never sent: the builder prepares again first. Both reads are under the job's lock.
      if (command.action === "send" && (await client.query(`SELECT 1 FROM app.v2_diary_share s
        WHERE (s.tenant_id,s.job_id)=($1,$2) AND NOT s.shared AND s.recorded_at > (SELECT max(u.recorded_at) FROM app.v2_friday_update u
          WHERE (u.tenant_id,u.job_id,u.week)=($1,$2,$3::date) AND u.action='prepare') LIMIT 1`,
        [context.tenantId, jobId, command.week])).rowCount) throw new FridayUpdateError("FRIDAY_MARKS_CHANGED");
      // H1 DV-01: the marks are read again under the diary-share lock, so an untick committed while Prepare was reading
      // (a second tab) drops its note here, and a later untick waits and records after this row, for Send's check above.
      const content = fridayContentV1.parse(command.action === "prepare" ? await this.preparedContent(client, context.tenantId, jobId, command.week, prepared!)
        : command.action === "edit" ? command.content : prior!.content);
      const sequence = (prior?.sequence ?? 0) + 1;
      const contentVersion = (prior?.contentVersion ?? 0) + Number(command.action !== "send");
      // The sent row is the durable record of the message. Rehearsal: the local inbox, never a provider. Pilot (CW-47):
      // the customer gets one emailed link to it afterwards, on the same tap (PilotFridaySendApplication).
      if (command.action === "send" && !pilot) assertV2Recipient(recipient);
      const snapshot = (await client.query<FridaySnapshot>(`INSERT INTO app.v2_friday_update
        (tenant_id, job_id, command_id, week, sequence, content_version, action, content, content_hash,
         recipient, actor_membership_id, request_hash, client_created_at, sent_at, sent_by, catcher_message)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
          CASE WHEN $7='send' THEN clock_timestamp() END, CASE WHEN $7='send' THEN $11::uuid END,$14)
        RETURNING ${columns}`, [context.tenantId, jobId, command.commandId, command.week, sequence, contentVersion,
        command.action, JSON.stringify(content), hash(content), recipient, actor, requestHash, command.clientCreatedAt,
        command.action === "send" ? fridayMessage({ content, week: command.week }, pilot) : null])).rows[0]!;
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
        eventType: `v2.friday_update.${command.action === "prepare" ? "prepared" : command.action === "edit" ? "edited" : pilot ? "sent" : "sent_to_catcher"}`,
        subjectType: "job", subjectRef: jobId,
        payload: { references: { commandId: command.commandId, updateSequence: String(sequence) },
          hashes: { content: snapshot.contentHash }, classifications: { action: "operational" } } }]);
      return { snapshot, captured: command.action === "send" };
    });
    if (result.captured && !pilot) captureV2Delivery("v2.friday_update", result.snapshot.recipient);
    return result.snapshot;
  }
  private async contact(db: TenantTransaction, tenantId: string, jobId: string, pilot = false) {
    if (pilot) {
      // CW-47: the job's current saved customer email, read as the pilot link issuer reads it; never from the page.
      const saved = (await db.$client.query<{ job: string | null; email: string | null }>(`SELECT j.id AS job, nullif(lower(btrim(r.payload->>'email')),'') AS email
        FROM app.job j LEFT JOIN app.job_party_current c ON (c.tenant_id,c.job_id)=(j.tenant_id,j.id)
        LEFT JOIN app.job_party_binding b ON (b.tenant_id,b.job_id,b.id)=(c.tenant_id,c.job_id,c.binding_id)
        LEFT JOIN app.customer_revision r ON (r.tenant_id,r.id)=(b.tenant_id,b.customer_revision_id)
        WHERE (j.tenant_id,j.id)=($1,$2)`, [tenantId, jobId])).rows[0];
      if (!saved?.job) throw new FridayUpdateError("NOT_FOUND");
      if (!saved.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(saved.email) || saved.email.endsWith(".invalid")) throw new FridayUpdateError("FRIDAY_CONTACT_REQUIRED");
      return saved.email;
    }
    const row = (await db.$client.query<{ recipient: string | null }>(`SELECT s.snapshot->'customer'->>'email' AS recipient
      FROM app.job j LEFT JOIN app.job_party_current c ON (c.tenant_id,c.job_id)=(j.tenant_id,j.id)
      LEFT JOIN app.job_party_snapshot s ON (s.tenant_id,s.binding_id)=(c.tenant_id,c.binding_id)
      WHERE (j.tenant_id,j.id)=($1,$2)`, [tenantId, jobId])).rows[0];
    if (!row) throw new FridayUpdateError("NOT_FOUND");
    if (!row.recipient) throw new FridayUpdateError("FRIDAY_CONTACT_REQUIRED");
    assertV2Recipient(row.recipient);
    return row.recipient;
  }
  private async latest(db: TenantTransaction, tenantId: string, jobId: string, week: string) {
    return (await db.$client.query<FridaySnapshot>(`SELECT ${columns} FROM app.v2_friday_update
      WHERE (tenant_id,job_id,week)=($1,$2,$3::date) ORDER BY sequence DESC LIMIT 1`, [tenantId, jobId, week])).rows[0] ?? null;
  }
  /** The week's diary notes with their marks: the builder's own notes, which the builder already sees. */
  async diaryLines(context: VerifiedTenantContext, jobId: string, week: string, digest: string) {
    fridayWeekDates(week);
    const [diary, shares] = await Promise.all([new JobSourceRepository(this.pool).read(context, jobId, digest, "diary"),
      new DiaryShareRepository(this.pool).read(context, jobId)]);
    return { entries: diary.entries, shares, ...diaryLinesForWeek(week, diary.entries, shares) };
  }
  private async preparedContent(client: TenantTransaction["$client"], tenantId: string, jobId: string, week: string,
    { tasks, site, entries }: PlanInputs) {
    if (!entries) return fridayContentFromPlan(week, tasks, [], site);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`diary_share:${jobId}`]);
    const shares = (await client.query<DiaryShareState>(`SELECT DISTINCT ON (diary_entry_id) diary_entry_id AS "diaryEntryId", shared
      FROM app.v2_diary_share WHERE (tenant_id,job_id)=($1,$2) ORDER BY diary_entry_id, sequence DESC`, [tenantId, jobId])).rows;
    return fridayContentFromPlan(week, tasks, diaryLinesForWeek(week, entries, shares).lines, site);
  }
  private async planContent(context: VerifiedTenantContext, jobId: string, week: string, digest?: string): Promise<PlanInputs> {
    // K3 review P2 (#1242): the job's effective plan (the accepted revision's once accepted), not the newest stored
    // one. A later unissued draft refreshes its own plan, which is not the work being done and which read() refuses
    // as a version conflict, so preparing would fail.
    // CW-05: also what happened on site this week (first evidence, finished on site, tasks marked Done), from the
    // job's own work-state events and task progress, read in the same transaction as the plan.
    const { plan, site } = await withTenant(this.pool, context, async db => {
      const client = db.$client, key = [context.tenantId, jobId];
      const plan = await new WorkPlanRepository(this.pool).readCurrentIn(client, context.tenantId, jobId);
      const events = (await client.query<{ kind: string; factAt: Date }>(`SELECT kind, fact_at AS "factAt" FROM app.job_work_state_event
        WHERE (tenant_id, job_id) = ($1, $2) AND kind IN ('first_site_evidence', 'finished_on_site', 'finished_cancelled')
        ORDER BY sequence`, key)).rows;
      const progress = (await client.query<{ scopeItemId: string; taskKey: string; kind: string; recordedAt: Date }>(`SELECT
          scope_item_id::text AS "scopeItemId", task_key AS "taskKey", kind, recorded_at AS "recordedAt" FROM app.v2_task_progress
        WHERE (tenant_id, job_id) = ($1, $2) ORDER BY scope_item_id, task_key, expected_version`, key)).rows;
      return { plan, site: { events: events.map(event => ({ kind: event.kind, factAt: new Date(event.factAt).toISOString() })),
        progress: progress.map(row => ({ ...row, recordedAt: new Date(row.recordedAt).toISOString() })) } };
    });
    // Diary text is offered only through a builder's "Customer can see this" mark, so a job with no marked note
    // (a draft job, whose diary is not readable yet) reads no diary at all.
    const marked = digest && (await new DiaryShareRepository(this.pool).read(context, jobId)).some(share => share.shared);
    const diary = marked ? await this.diaryLines(context, jobId, week, digest) : null;
    return { tasks: plan?.tasks ?? [], site, entries: diary?.entries ?? null };
  }
}
