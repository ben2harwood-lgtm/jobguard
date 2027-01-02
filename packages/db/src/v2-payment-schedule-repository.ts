import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { v2FeatureMode } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { isPilotLinkedPracticeContext, withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { requireV2Features } from "./v2-feature-gate.js";
import { approvalsBeforeDue, initialStageAmounts, paymentScheduleSetV1, paymentScheduleTaskDoneV1, PaymentScheduleError, pounds, projectPaymentSchedule,
  replayPaymentSchedule, stageDraftCommandV1, stageDraftWithdrawCommandV1, type FrozenStage, type PaymentStage,
  type ScheduleFact } from "./v2-payment-schedule.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";
import { approvedExtrasTotal } from "./v2-approved-extras.js";

type DraftRow = { stageIndex: number; draftNo: number; commandId: string; amountPence: string; countedApprovalIds: string[];
  requestDigest: string; recordedAt: Date; withdrawnAt: Date | null; withdrawReason: string | null;
  quoteRevisionId: string; netPence: string; extras: { variationId: string; description: string }[] | null };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Saved = { tenant_id: string; command_id: string; quote_revision_id: string; job_id: string; stages: PaymentStage[];
  actor_membership_id: string; recorded_at: Date; recorded_order: string; expected_version: number;
  /** K5 review P1 on d5e4ddb9: the approvals visible as the schedule was set are its "before" extras, by id. */
  prior_approval_ids: string[] };

export class PaymentScheduleRepository {
  private readonly plans: WorkPlanRepository;
  constructor(private readonly pool: Pool) { this.plans = new WorkPlanRepository(pool); }

  /**
   * PILOT-SCHEDULE-CARD: the rehearsal, or the pilot. Codex BQ5-P1: in the pilot this repository checks for itself,
   * before any schedule row is read or written, that the database carries the pilot marker and that the context came
   * from a linked practice session the pilot admits; it doesn't trust how the caller made the context. Any other
   * environment is refused before anything is read.
   */
  private async fence(context: VerifiedTenantContext) {
    const mode = v2FeatureMode(process.env);
    if (mode === null) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (mode === "pilot") {
      await requireV2Features(this.pool, "open");
      if (!(await isPilotLinkedPracticeContext(this.pool, context))) throw new PracticeAccessError("UNAUTHENTICATED");
    }
  }

  async read(context: VerifiedTenantContext, jobId: string) {
    await this.fence(context);
    return withTenant(this.pool, context, async db => {
      const client = db.$client;
      // Desktop Codex P2 on the K5 train: READ COMMITTED gives each query its own snapshot. Every input is insert-only,
      // so an unchanged stamp before and after means no input committed in between; otherwise read again.
      for (let attempt = 0; attempt < 5; attempt++) {
        // K5 review P2: the view is projected at the moment the freeze checked, so nothing it shows as due is unstored.
        // The stamp comes first: an approval committed before it started before this moment, and one committed after it
        // changes the second stamp, so the read goes again.
        const stamp = await this.stamp(client, context.tenantId, jobId);
        const now = await this.freezeReachedStages(db, context.tenantId, jobId);
        const view = await this.readOnce(client, context, jobId, now);
        if (await this.stamp(client, context.tenantId, jobId) === stamp) return view;
      }
      throw new PaymentScheduleError("SCHEDULE_STALE");
    });
  }

  /**
   * K5 review P1: a date stage is frozen the first time a read (or a draft) finds it due, so no screen shows a due amount
   * that is not stored. The freeze runs under the schedule lock and records the approvals committed by then; an
   * approval stamped before the due moment that commits after the freeze is not counted and goes after the stage,
   * as it does for a task stage. Task and acceptance stages are already frozen by their own commands.
   */
  private async freezeReachedStages(db: TenantTransaction, tenantId: string, jobId: string): Promise<string> {
    const client = db.$client;
    const now = await this.clock(client);
    const reached = async () => {
      const head = await this.head(client, tenantId, jobId);
      const saved = await this.schedule(client, tenantId, jobId, head.revision);
      if (!saved) return null;
      const frozen = await this.frozenRows(client, tenantId, jobId, saved.quote_revision_id);
      const dates: { index: number; at: string }[] = [];
      for (const [index, stage] of saved.stages.entries()) {
        if (stage.trigger.kind !== "date" || frozen.some(row => row.index === index)) continue;
        const at = await this.dateDueAt(client, saved, stage.trigger.date);
        if (at <= now) dates.push({ index, at });
      }
      const open = dates.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.index - b.index);
      return open.length ? { head, saved, open } : null;
    };
    if (!await reached()) return now;
    await this.lock(client, tenantId, jobId);
    const found = await reached();
    if (!found) return now;
    // PS-05 (desktop Codex P1 at a5b0d7ea): stages due at the same instant freeze together, from one approval read.
    // Frozen one by one, an approval committing between the reads would count on the second stage and not the first.
    const groups = new Map<string, number[]>();
    for (const fact of found.open) groups.set(fact.at, [...groups.get(fact.at) ?? [], fact.index]);
    for (const [at, indexes] of groups) {
      await this.freeze(db, Number(found.head.net), found.saved, indexes, at, randomUUID(), "system:billing_schedule");
    }
    return now;
  }

  /** One statement, so one snapshot: how many rows each schedule input has for this job. */
  private async stamp(client: PoolClient, tenantId: string, jobId: string) {
    const drafts = (await client.query<{ ok: boolean }>("SELECT to_regclass('app.v2_stage_invoice_draft') IS NOT NULL AS ok")).rows[0]?.ok;
    const { rows: [row] } = await client.query<{ stamp: string }>(`SELECT concat_ws(':',
      (SELECT count(*) FROM app.variation_approval WHERE (tenant_id,job_id)=($1,$2)),
      (SELECT count(*) FROM app.v2_payment_schedule WHERE (tenant_id,job_id)=($1,$2)),
      (SELECT count(*) FROM app.v2_payment_schedule_task_done WHERE (tenant_id,job_id)=($1,$2)),
      (SELECT count(*) FROM app.v2_payment_stage_due WHERE (tenant_id,job_id)=($1,$2))${drafts ? `,
      (SELECT count(*) FROM app.v2_stage_invoice_draft WHERE (tenant_id,job_id)=($1,$2)),
      (SELECT count(*) FROM app.v2_stage_invoice_draft_withdrawal WHERE (tenant_id,job_id)=($1,$2))` : ""}) AS stamp`, [tenantId, jobId]);
    return row!.stamp;
  }

  private async readOnce(client: PoolClient, context: VerifiedTenantContext, jobId: string, now: string) {
    const head = await this.head(client, context.tenantId, jobId);
    const saved = await this.schedule(client, context.tenantId, jobId, head.revision);
    const tasks = await this.effectiveTasks(client, context.tenantId, jobId, head.revision);
    const base = { jobId, quoteRevisionId: head.revision, acceptedTotal: pounds(Number(head.net)),
      basis: "net" as const, environment: "synthetic_demo" as const, tasks, realExternalActions: 0 };
    if (!saved) return { ...base, schedule: null };
    const { facts } = await this.facts(client, context.tenantId, jobId, saved);
    const frozen = await this.frozenRows(client, context.tenantId, jobId, saved.quote_revision_id);
    const { allocations, ...projected } = projectPaymentSchedule(Number(head.net), saved.stages, facts, now, frozen);
    // A trigger task that left the effective plan stays visible; its amount stays in the total.
    const drafts = await this.drafts(client, context.tenantId, jobId, saved.quote_revision_id);
    const stages = projected.stages.map((stage, index) => ({ ...stage, triggerRemoved: stage.status === "planned" &&
      stage.trigger.kind === "task" && !hasTask(tasks, stage.trigger.scopeItemId, stage.trigger.taskKey),
      // K5B-1: drafts only, never an invoice.
      drafts: drafts.filter(draft => draft.stageIndex === index).map(draft => publicDraft(draft, allocations[index]!)) }));
    // V2-K5A-1 read-only check: the shared rule's total, which equals extras before plus since the schedule.
    const extrasTotal = pounds(await approvedExtrasTotal(client, context.tenantId, jobId));
    return { ...base, schedule: { ...projected, stages, extrasTotal,
      version: await this.currentVersion(client, context.tenantId, jobId, saved.quote_revision_id), commandId: saved.command_id, actorMembershipId: saved.actor_membership_id,
      recordedAt: saved.recorded_at.toISOString() } };
  }

  async set(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    await this.fence(context);
    const parsed = paymentScheduleSetV1.safeParse(raw);
    if (!parsed.success || parsed.data.jobId !== jobId) throw new PaymentScheduleError("SCHEDULE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async db => {
      const client = db.$client;
      const { rows: [actor] } = await client.query<{id: string | null}>("SELECT app.v2_work_plan_editor($1) AS id",
        [createHash("sha256").update(sessionId).digest("hex")]);
      if (!actor?.id) throw new PaymentScheduleError("SCHEDULE_BUILDER_REQUIRED");
      // Serialize this tenant's two schedule commands, including cross-job replay identities.
      await this.lock(client, context.tenantId, jobId);
      const head = await this.head(client, context.tenantId, jobId);
      const { rows: [existing] } = await client.query<Saved>(`SELECT * FROM app.v2_payment_schedule
        WHERE tenant_id=$1 AND command_id=$2`, [context.tenantId, command.commandId]);
      if (existing) {
        const matches = existing.job_id === jobId && existing.quote_revision_id === command.quoteRevisionId &&
          existing.expected_version === command.expectedVersion && existing.actor_membership_id === actor.id &&
          (await client.query<{matches:boolean}>("SELECT $1::jsonb = $2::jsonb AS matches",
            [JSON.stringify(existing.stages), JSON.stringify(command.stages)])).rows[0]?.matches;
        if (!matches) throw new PaymentScheduleError("SCHEDULE_REPLAY_CONFLICT");
        return this.receipt(existing);
      }
      // A command id is tenant-wide: a task-done, draft or withdrawal command with this id refuses (K5B-1, both directions).
      if (await this.commandUsed(client, context.tenantId, command.commandId)) throw new PaymentScheduleError("SCHEDULE_REPLAY_CONFLICT");
      if (command.expectedVersion !== 0 || head.revision !== command.quoteRevisionId ||
        (await client.query(`SELECT 1 FROM app.v2_payment_schedule WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)`,
          [context.tenantId, jobId, head.revision])).rowCount) throw new PaymentScheduleError("SCHEDULE_STALE");
      try { initialStageAmounts(Number(head.net), command.stages); }
      catch { throw new PaymentScheduleError("SCHEDULE_INVALID"); }
      // K5A-2: triggers bind the effective plan, so custom-scope-item tasks count too.
      const tasks = await this.effectiveTasks(client, context.tenantId, jobId, head.revision);
      for (const stage of command.stages) {
        if (stage.trigger.kind === "task" && !hasTask(tasks, stage.trigger.scopeItemId, stage.trigger.taskKey)) {
          throw new PaymentScheduleError("SCHEDULE_INVALID");
        }
      }
      // BL-03 (2261): the insert trigger share-locks the job row and checks the quote is still the accepted one, so a
      // schedule never commits after a cancellation (or a new acceptance) that the plain head read above missed.
      const { rows: [saved] } = await client.query<Saved>(`INSERT INTO app.v2_payment_schedule
        (tenant_id,job_id,quote_revision_id,command_id,expected_version,stages,actor_membership_id,prior_approval_ids)
        VALUES($1,$2,$3,$4,$5,$6,$7,(SELECT coalesce(array_agg(a.id), '{}') FROM app.variation_approval a
          WHERE (a.tenant_id,a.job_id)=($1,$2))) RETURNING *,
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_order`, [context.tenantId, jobId, head.revision,
        command.commandId, command.expectedVersion, JSON.stringify(command.stages), actor.id]).catch((error: { message?: string }) => {
        if (error?.message === "SCHEDULE_ACCEPTANCE_CHANGED") throw new PaymentScheduleError("SCHEDULE_STALE");
        throw error;
      });
      // Desktop Codex P1 at 297ca189: approvals don't take the plan lock. An omission approved after the check above is
      // in the insert's opening approvals while its removed task stays a trigger on this immutable schedule. Every
      // approval the insert saw is visible to this later read, so check the triggers again under the same approvals.
      const after = await this.effectiveTasks(client, context.tenantId, jobId, head.revision);
      if (command.stages.some(stage => stage.trigger.kind === "task" && !hasTask(after, stage.trigger.scopeItemId, stage.trigger.taskKey))) {
        throw new PaymentScheduleError("SCHEDULE_INVALID");
      }
      await this.freeze(db, Number(head.net), saved!, command.stages.flatMap((stage, index) =>
        stage.trigger.kind === "acceptance" ? [index] : []), saved!.recorded_order, command.commandId, `membership:${actor.id}`);
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor.id}`,
        eventType: "v2.billing_schedule.set", subjectType: "job", subjectRef: jobId,
        payload: { references: { commandId: command.commandId, quoteRevisionId: head.revision, scheduleVersion: "1" },
          classifications: { action: "operational" } } }]);
      return this.receipt(saved!);
    });
  }

  private async currentVersion(client: PoolClient, tenantId: string, jobId: string, revision: string) {
    const { rows: [row] } = await client.query<{n:number}>(`SELECT count(*)::int + 1 AS n
      FROM app.v2_payment_schedule_task_done WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)`, [tenantId, jobId, revision]);
    return row!.n;
  }

  async recordTaskDone(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    await this.fence(context);
    const parsed = paymentScheduleTaskDoneV1.safeParse(raw);
    if (!parsed.success || parsed.data.jobId !== jobId) throw new PaymentScheduleError("SCHEDULE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async db => {
      const client = db.$client;
      const { rows: [actor] } = await client.query<{id:string|null}>("SELECT app.v2_work_plan_editor($1) AS id",
        [createHash("sha256").update(sessionId).digest("hex")]);
      if (!actor?.id) throw new PaymentScheduleError("SCHEDULE_BUILDER_REQUIRED");
      await this.lock(client, context.tenantId, jobId);
      const head = await this.head(client, context.tenantId, jobId);
      const values = [context.tenantId, jobId, command.quoteRevisionId, command.commandId, command.expectedVersion,
        command.scopeItemId, command.taskKey, actor.id];
      const { rows: [replay] } = await client.query<{matches:boolean; recordedAt:Date}>(`SELECT
        (job_id,quote_revision_id,expected_version,scope_item_id,template_task_key,actor_membership_id)
          = ($2,$3,$5,$6,$7,$8) AS matches, recorded_at AS "recordedAt"
        FROM app.v2_payment_schedule_task_done WHERE tenant_id=$1 AND command_id=$4`, values);
      if (replay) {
        // PS-04 (desktop Codex P2 at 896b4799): the extra revision a confirmation named is part of the request. It is
        // kept on the confirmation's audit event (written in the same transaction), so a retry naming another
        // revision, or dropping or adding one, conflicts. Confirmations from before PS-04 named none.
        const { rows: [named] } = await client.query<{ revision: string | null }>(`SELECT
          nullif(payload->'references'->>'variationRevisionId','none') AS revision FROM app.audit_event
          WHERE tenant_id=$1 AND event_type='v2.billing_schedule.task_recorded'
            AND lower(payload->'references'->>'commandId')=lower($2)`, [context.tenantId, command.commandId]);
        // Desktop Codex P2 at dc05f285: the confirmation row matches the command id as a UUID, so the audit event is
        // matched case-blind too. A confirmation with no audit event can't show what it named, so its replay conflicts;
        // one recorded before PS-04 named no revision.
        if (!replay.matches || !named || named.revision !== (command.variationRevisionId?.toLowerCase() ?? null)) {
          throw new PaymentScheduleError("SCHEDULE_REPLAY_CONFLICT");
        }
        return {commandId:command.commandId,version:command.expectedVersion+1,recordedAt:replay.recordedAt.toISOString()};
      }
      if (await this.commandUsed(client, context.tenantId, command.commandId)) throw new PaymentScheduleError("SCHEDULE_REPLAY_CONFLICT");
      const schedule = await this.schedule(client, context.tenantId, jobId, command.quoteRevisionId);
      if (!schedule || head.revision !== command.quoteRevisionId ||
        await this.currentVersion(client,context.tenantId,jobId,head.revision) !== command.expectedVersion) {
        throw new PaymentScheduleError("SCHEDULE_STALE");
      }
      if (!schedule.stages.some(stage => stage.trigger.kind === "task" &&
        stage.trigger.scopeItemId === command.scopeItemId && stage.trigger.taskKey === command.taskKey)) {
        throw new PaymentScheduleError("SCHEDULE_INVALID");
      }
      // K5A-2: the task must still be in the effective plan, read in this transaction under the lock.
      const planned = await this.effectiveTasks(client, context.tenantId, jobId, head.revision);
      if (!hasTask(planned, command.scopeItemId, command.taskKey)) throw new PaymentScheduleError("SCHEDULE_INVALID");
      // PS-04: an extra approved again since the builder's view (it grew, or shrank) keeps its scope id and task key,
      // so the view is stale: refuse it before anything is frozen.
      if (!taskAtRevision(planned, command.scopeItemId, command.taskKey, command.variationRevisionId)) {
        throw new PaymentScheduleError("SCHEDULE_STALE");
      }
      const {rows:[already]} = await client.query(`SELECT 1 FROM app.v2_payment_schedule_task_done
        WHERE (tenant_id,job_id,quote_revision_id,scope_item_id,template_task_key)=($1,$2,$3,$4,$5)`,
      [context.tenantId,jobId,head.revision,command.scopeItemId,command.taskKey]);
      if (already) throw new PaymentScheduleError("SCHEDULE_STALE");
      // A replay identity is tenant-wide across both schedule commands.
      if ((await client.query("SELECT 1 FROM app.v2_payment_schedule WHERE tenant_id=$1 AND command_id=$2",
        [context.tenantId,command.commandId])).rowCount) throw new PaymentScheduleError("SCHEDULE_REPLAY_CONFLICT");
      const {rows:[saved]} = await client.query<{recordedAt:Date; at:string}>(`INSERT INTO app.v2_payment_schedule_task_done
        (tenant_id,job_id,quote_revision_id,command_id,expected_version,scope_item_id,template_task_key,actor_membership_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING recorded_at AS "recordedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,values);
      await this.freeze(db, Number(head.net), schedule, schedule.stages.flatMap((stage, index) => stage.trigger.kind === "task" &&
        stage.trigger.scopeItemId === command.scopeItemId && stage.trigger.taskKey === command.taskKey ? [index] : []),
      saved!.at, command.commandId, `membership:${actor.id}`);
      // Desktop Codex P1 at 11863085: approvals don't take the plan lock, and each READ COMMITTED statement sees new
      // commits. An omission approved after the plan check but before the freeze would be counted in the frozen amount
      // while its task is recorded done. Read the plan again now: whatever the freeze counted is visible here too, so
      // the task is still planned under exactly the approvals the freeze used, or the whole command is refused.
      const after = await this.effectiveTasks(client, context.tenantId, jobId, head.revision);
      if (!hasTask(after, command.scopeItemId, command.taskKey)) throw new PaymentScheduleError("SCHEDULE_INVALID");
      // PS-04: the same holds for a revision of the extra approved during this command: the freeze counted it, so
      // the builder never saw the amount it froze.
      if (!taskAtRevision(after, command.scopeItemId, command.taskKey, command.variationRevisionId)) {
        throw new PaymentScheduleError("SCHEDULE_STALE");
      }
      await appendAuditBatch(db,[{id:randomUUID(),version:"audit.v1",actorRef:`membership:${actor.id}`,
        eventType:"v2.billing_schedule.task_recorded",subjectType:"job",subjectRef:jobId,
        payload:{references:{commandId:command.commandId,quoteRevisionId:head.revision,scopeItemId:command.scopeItemId,
          taskKey:command.taskKey,scheduleVersion:String(command.expectedVersion+1),
          variationRevisionId:command.variationRevisionId?.toLowerCase() ?? "none"},classifications:{action:"operational"}}}]);
      return {commandId:command.commandId,version:command.expectedVersion+1,recordedAt:saved!.recordedAt.toISOString()};
    });
  }

  /**
   * K5B-1: draft the stage's invoice from its frozen row. A due stage with no frozen row (a date stage, or a stage
   * from before 2139) is frozen here, in this transaction, at the moment it became due. A stage not due is refused.
   */
  async draftStage(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    await this.fence(context);
    const parsed = stageDraftCommandV1.safeParse(raw);
    if (!parsed.success) throw new PaymentScheduleError("SCHEDULE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async db => {
      const client = db.$client;
      const actor = await this.actor(client, sessionId);
      await this.lock(client, context.tenantId, jobId);
      const head = await this.head(client, context.tenantId, jobId);
      const requestDigest = digest({ jobId, actor, command });
      const prior = await this.draftByCommand(client, context.tenantId, command.commandId);
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new PaymentScheduleError("STAGE_DRAFT_COMMAND_CONFLICT");
        return this.commandDraft(client, context.tenantId, jobId, prior);
      }
      if (await this.commandUsed(client, context.tenantId, command.commandId)) throw new PaymentScheduleError("STAGE_DRAFT_COMMAND_CONFLICT");
      // Desktop Codex P1: a tab still showing an earlier accepted quote can't draft against the one accepted since.
      if (command.quoteRevisionId !== head.revision) throw new PaymentScheduleError("SCHEDULE_STALE");
      const saved = await this.schedule(client, context.tenantId, jobId, head.revision);
      if (!saved || command.stageIndex >= saved.stages.length) throw new PaymentScheduleError("SCHEDULE_INVALID");
      const key = [context.tenantId, jobId, saved.quote_revision_id] as const;
      let frozen = (await this.frozenRows(client, ...key)).find(row => row.index === command.stageIndex);
      if (!frozen) {
        // Due by the same facts the screen projects (London midnight for a date, capped at the schedule start).
        const { facts } = await this.facts(client, context.tenantId, jobId, saved);
        const due = facts.find(fact => fact.kind === "due" && fact.index === command.stageIndex);
        if (!due || due.at > await this.clock(client)) throw new PaymentScheduleError("STAGE_NOT_DUE");
        // PS-05: every unfrozen stage due at this same instant freezes with it, from the same approval read, so a
        // draft can't give this stage an approval its sibling (frozen later) would count differently.
        const already = new Set((await this.frozenRows(client, ...key)).map(row => row.index));
        const together = facts.flatMap(fact => fact.kind === "due" && fact.at === due.at && !already.has(fact.index)
          ? [fact.index] : []).sort((a, b) => a - b);
        await this.freeze(db, Number(head.net), saved, together, due.at, command.commandId, `membership:${actor}`);
        frozen = (await this.frozenRows(client, ...key)).find(row => row.index === command.stageIndex)!;
      }
      const drafts = (await this.drafts(client, ...key)).filter(draft => draft.stageIndex === command.stageIndex);
      if (drafts.some(draft => !draft.withdrawnAt)) throw new PaymentScheduleError("STAGE_DRAFT_LIVE");
      const draftNo = drafts.length + 1;
      // Only the frozen row's columns are copied; the trigger checks they still match it.
      await client.query(`INSERT INTO app.v2_stage_invoice_draft (tenant_id,job_id,quote_revision_id,stage_index,draft_no,
          command_id,amount_pence,counted_approval_ids,request_digest,actor_membership_id)
        SELECT tenant_id,job_id,quote_revision_id,stage_index,$5,$6,amount_pence,counted_approval_ids,$7,$8
        FROM app.v2_payment_stage_due WHERE (tenant_id,job_id,quote_revision_id,stage_index)=($1,$2,$3,$4)`,
      [...key, command.stageIndex, draftNo, command.commandId, requestDigest, actor]);
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
        eventType: "v2.billing_stage.draft_made", subjectType: "job", subjectRef: jobId,
        payload: { references: { commandId: command.commandId, quoteRevisionId: key[2], stageIndex: String(command.stageIndex),
          draftNo: String(draftNo), amountPence: String(frozen.amountPence) }, hashes: { request: requestDigest },
        classifications: { action: "operational" } } }]);
      return this.commandDraft(client, context.tenantId, jobId, (await this.draftByCommand(client, context.tenantId, command.commandId))!);
    });
  }

  /** K5B-1: withdraw a live draft. The frozen amount never changes; a fresh draft can then be made. */
  async withdrawDraft(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    await this.fence(context);
    const parsed = stageDraftWithdrawCommandV1.safeParse(raw);
    if (!parsed.success) throw new PaymentScheduleError("SCHEDULE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async db => {
      const client = db.$client;
      const actor = await this.actor(client, sessionId);
      await this.lock(client, context.tenantId, jobId);
      const head = await this.head(client, context.tenantId, jobId);
      const requestDigest = digest({ jobId, actor, command });
      const { rows: [prior] } = await client.query<{ requestDigest: string; quoteRevisionId: string }>(`SELECT request_digest AS "requestDigest",
        quote_revision_id AS "quoteRevisionId" FROM app.v2_stage_invoice_draft_withdrawal WHERE (tenant_id,command_id)=($1,$2)`,
      [context.tenantId, command.commandId]);
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new PaymentScheduleError("STAGE_DRAFT_COMMAND_CONFLICT");
      } else {
        if (await this.commandUsed(client, context.tenantId, command.commandId)) throw new PaymentScheduleError("STAGE_DRAFT_COMMAND_CONFLICT");
        // Desktop Codex P1: stage and draft numbers repeat across accepted quotes, so the shown quote must still be current.
        if (command.quoteRevisionId !== head.revision) throw new PaymentScheduleError("SCHEDULE_STALE");
        const draft = (await this.drafts(client, context.tenantId, jobId, head.revision))
          .find(row => row.stageIndex === command.stageIndex && row.draftNo === command.draftNo);
        if (!draft) throw new PaymentScheduleError("STAGE_DRAFT_NOT_FOUND");
        if (draft.withdrawnAt) throw new PaymentScheduleError("SCHEDULE_STALE");
        await client.query(`INSERT INTO app.v2_stage_invoice_draft_withdrawal (tenant_id,job_id,quote_revision_id,stage_index,draft_no,
            command_id,reason,request_digest,actor_membership_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [context.tenantId, jobId, head.revision, command.stageIndex, command.draftNo, command.commandId, command.reason, requestDigest, actor]);
        await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
          eventType: "v2.billing_stage.draft_withdrawn", subjectType: "job", subjectRef: jobId,
          payload: { references: { commandId: command.commandId, quoteRevisionId: head.revision, stageIndex: String(command.stageIndex),
            draftNo: String(command.draftNo) }, hashes: { request: requestDigest, reason: digest(command.reason) },
          classifications: { action: "operational" } } }]);
      }
      const draft = (await this.drafts(client, context.tenantId, jobId, prior?.quoteRevisionId ?? head.revision))
        .find(row => row.stageIndex === command.stageIndex && row.draftNo === command.draftNo)!;
      return this.commandDraft(client, context.tenantId, jobId, draft);
    });
  }

  private async actor(client: PoolClient, sessionId: string) {
    const { rows: [actor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id",
      [createHash("sha256").update(sessionId).digest("hex")]);
    if (!actor?.id) throw new PaymentScheduleError("SCHEDULE_BUILDER_REQUIRED");
    return actor.id;
  }

  /** A command id is tenant-wide across the schedule and draft commands. */
  private async commandUsed(client: PoolClient, tenantId: string, commandId: string) {
    const drafts = (await client.query<{ ok: boolean }>("SELECT to_regclass('app.v2_stage_invoice_draft') IS NOT NULL AS ok")).rows[0]?.ok;
    return Boolean((await client.query(`SELECT 1 FROM app.v2_payment_schedule WHERE tenant_id=$1 AND command_id=$2
      UNION ALL SELECT 1 FROM app.v2_payment_schedule_task_done WHERE tenant_id=$1 AND command_id=$2${drafts ? `
      UNION ALL SELECT 1 FROM app.v2_stage_invoice_draft WHERE tenant_id=$1 AND command_id=$2
      UNION ALL SELECT 1 FROM app.v2_stage_invoice_draft_withdrawal WHERE tenant_id=$1 AND command_id=$2` : ""}`,
    [tenantId, commandId])).rowCount);
  }

  private async drafts(client: PoolClient, tenantId: string, jobId: string, revision: string) {
    if (!(await client.query<{ ok: boolean }>("SELECT to_regclass('app.v2_stage_invoice_draft') IS NOT NULL AS ok")).rows[0]?.ok) return [];
    return (await client.query<DraftRow>(`${draftSelect} WHERE (d.tenant_id,d.job_id,d.quote_revision_id)=($1,$2,$3)
      ORDER BY d.stage_index, d.draft_no`, [tenantId, jobId, revision])).rows;
  }

  private async draftByCommand(client: PoolClient, tenantId: string, commandId: string) {
    return (await client.query<DraftRow>(`${draftSelect} WHERE d.tenant_id=$1 AND d.command_id=$2`, [tenantId, commandId])).rows[0];
  }

  // Commands (including replays) use the draft's own quote and frozen stages, just like a schedule read.
  private async commandDraft(client: PoolClient, tenantId: string, jobId: string, draft: DraftRow) {
    if (!draft.extras?.length) return publicDraft(draft, new Map());
    const saved = await this.schedule(client, tenantId, jobId, draft.quoteRevisionId);
    if (!saved) throw new PaymentScheduleError("SCHEDULE_STALE");
    const { facts } = await this.facts(client, tenantId, jobId, saved);
    const frozen = await this.frozenRows(client, tenantId, jobId, draft.quoteRevisionId);
    const { allocations } = replayPaymentSchedule(Number(draft.netPence), saved.stages, facts, await this.clock(client), frozen);
    return publicDraft(draft, allocations[draft.stageIndex]!);
  }

  private receipt(saved: Saved) {
    return { commandId: saved.command_id, quoteRevisionId: saved.quote_revision_id, version: 1,
      actorMembershipId: saved.actor_membership_id, recordedAt: saved.recorded_at.toISOString(),
      environment: "synthetic_demo", realExternalActions: 0 };
  }

  private async head(client: PoolClient, tenantId: string, jobId: string) {
    const { rows: [head] } = await client.query<{revision: string; net: string}>(`
      SELECT q.quote_revision_id AS revision, q.snapshot->>'netPence' AS net
      FROM app.job j JOIN app.quote_document_version q
        ON (q.tenant_id,q.job_id,q.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
      JOIN app.quote_acceptance a ON (a.tenant_id,a.job_id,a.document_id)=(q.tenant_id,q.job_id,q.id)
      WHERE (j.tenant_id,j.id)=($1,$2)`, [tenantId, jobId]);
    if (!head || head.net === null) throw new PaymentScheduleError("SCHEDULE_ACCEPTANCE_REQUIRED");
    return head;
  }

  /** A date stage is due from London midnight on its date, and never before the schedule started. */
  private async dateDueAt(client: PoolClient, saved: Saved, date: string) {
    const row = (await client.query<{at:string}>(`SELECT to_char(
      ($1::date::timestamp AT TIME ZONE 'Europe/London') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`, [date])).rows[0]!;
    return row.at < saved.recorded_order ? saved.recorded_order : row.at;
  }

  private async facts(client: PoolClient, tenantId: string, jobId: string, saved: Saved) {
    // Fixed-width UTC text preserves PostgreSQL microseconds for ordering and the schedule boundary.
    const start = saved.recorded_order;
    const facts: ScheduleFact[] = [];
    const approvalIds: string[] = [];
    const approvalTimes: { id: string; at: string }[] = [];
    for (const [index, stage] of saved.stages.entries()) {
      let at: string | undefined;
      if (stage.trigger.kind === "acceptance") at = start;
      if (stage.trigger.kind === "date") at = await this.dateDueAt(client, saved, stage.trigger.date);
      if (stage.trigger.kind === "task") {
        const row = (await client.query<{at:string}>(`SELECT
          to_char(min(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
          FROM app.v2_payment_schedule_task_done
          WHERE (tenant_id,job_id,quote_revision_id,scope_item_id,template_task_key)=($1,$2,$3,$4,$5)`,
        [tenantId, jobId, saved.quote_revision_id, stage.trigger.scopeItemId, stage.trigger.taskKey])).rows[0];
        if (row?.at) at = row.at;
      }
      if (at) facts.push({ kind: "due", at: at < start ? start : at, index });
    }
    const approvals = (await client.query<{id:string; variation_id:string; pence:string; at:string}>(`
      SELECT a.id,a.variation_id,a.signed_delta_pence AS pence,
        to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM app.variation_approval a JOIN app.variation_revision r
        ON (r.tenant_id,r.job_id,r.variation_id,r.id,r.revision,r.content_hash,r.signed_delta_pence)
         = (a.tenant_id,a.job_id,a.variation_id,a.revision_id,a.revision,a.content_hash,a.signed_delta_pence)
      -- V2-K5A-1: every approved extra counts, whatever its origin (including none), as in job profit.
      WHERE (a.tenant_id,a.job_id)=($1,$2)
      ORDER BY a.created_at,a.variation_id,a.revision,a.id`, [tenantId, jobId])).rows;
    const initial = new Map<string, number>();
    // One read: the frozen amount and its counted ids come from this same row set (plan-check condition 1).
    for (const approval of approvals) {
      approvalIds.push(approval.id);
      // Before the schedule means visible when it was set (its recorded ids), not stamped earlier: an approval whose
      // transaction began before the schedule but committed after it is an extra from the schedule start on.
      const at = approval.at < start ? start : approval.at;
      approvalTimes.push({ id: approval.id, at });
      if (saved.prior_approval_ids.includes(approval.id)) {
        initial.set(approval.variation_id, Number(approval.pence));
        facts.push({ kind: "prior_extra", at, variationId: approval.variation_id, pence: Number(approval.pence) });
      }
      else facts.push({ kind: "extra", at, variationId: approval.variation_id, approvalId: approval.id,
        pence: Number(approval.pence) - (initial.get(approval.variation_id) ?? 0) });
    }
    return { facts, approvalIds, approvalTimes };
  }

  private async schedule(client: PoolClient, tenantId: string, jobId: string, revision: string) {
    const { rows: [saved] } = await client.query<Saved>(`SELECT *,
      to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_order
      FROM app.v2_payment_schedule
      WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)`, [tenantId, jobId, revision]);
    return saved;
  }

  /**
   * One lock order for every schedule command: the job's quote draft row first, the plan editor's lock
   * (WorkPlanRepository.planHead), then the tenant's schedule lock. A plan edit and a task record for the same
   * job therefore run one after the other, so the effective plan read below is the committed one.
   */
  private async lock(client: PoolClient, tenantId: string, jobId: string) {
    await client.query(`SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR UPDATE`, [tenantId, jobId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`v2-schedule:${tenantId}`]);
  }

  private async clock(client: PoolClient) {
    const { rows: [clock] } = await client.query<{now: string}>(`SELECT
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`);
    return clock!.now;
  }

  private async effectiveTasks(client: PoolClient, tenantId: string, jobId: string, revision: string) {
    const plan = await this.plans.readEffectivePlan(client, [tenantId, jobId, revision]);
    // PS-04: an approved extra's task carries the extra's current approved revision, read in the same plan snapshot.
    const revisions = new Map((plan?.scopeItems ?? []).flatMap(item =>
      item.variationRevisionId ? [[item.scopeItemId, item.variationRevisionId] as const] : []));
    // PS-04 (desktop Codex P1 at 896b4799): the screen shows what the builder confirms, so each extra's task carries
    // that approved revision's own wording and quantity, from the same transaction.
    const { rows: shown } = await client.query<{ id: string; description: string; quantity: string; unit: string }>(`SELECT
      id::text, description, quantity_decimal AS quantity, unit FROM app.variation_revision
      WHERE tenant_id=$1 AND job_id=$2 AND id = ANY($3::uuid[])`, [tenantId, jobId, [...new Set(revisions.values())]]);
    const work = new Map(shown.map(row => [row.id, { description: row.description, quantity: row.quantity, unit: row.unit }]));
    return (plan?.tasks ?? []).map(task => {
      const variationRevisionId = revisions.get(task.scopeItemId);
      return { scopeItemId: task.scopeItemId, taskKey: task.key,
        ...(variationRevisionId && { variationRevisionId, extra: work.get(variationRevisionId) ?? null }) };
    });
  }

  private async frozenRows(client: PoolClient, tenantId: string, jobId: string, revision: string): Promise<FrozenStage[]> {
    const { rows } = await client.query<{index: number; at: string; countedApprovalIds: string[]; amountPence: string}>(`
      SELECT stage_index AS index, counted_approval_ids AS "countedApprovalIds", amount_pence AS "amountPence",
        to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM app.v2_payment_stage_due WHERE (tenant_id,job_id,quote_revision_id)=($1,$2,$3)`, [tenantId, jobId, revision]);
    return rows.map(row => ({ index: row.index, at: row.at, countedApprovalIds: row.countedApprovalIds,
      amountPence: Number(row.amountPence) }));
  }

  /** K5A-2: freeze the stages this command makes due, in its transaction, with one audit event each. */
  private async freeze(db: TenantTransaction, total: number, saved: Saved, indexes: number[],
    at: string, commandId: string, actorRef: string) {
    if (!indexes.length) return;
    const client = db.$client;
    const key = [saved.tenant_id, saved.job_id, saved.quote_revision_id] as const;
    const { facts, approvalTimes } = await this.facts(client, key[0], key[1], saved);
    const existing = await this.frozenRows(client, ...key);
    const now = await this.clock(client);
    // PS-05: stages due at one instant freeze together. Before PS-05 a draft could freeze one of them alone, and no
    // replay can say what its open twin should be: the stored twin may predate approvals that committed later, or hold
    // an amount older code worked out (desktop Codex P1s at dc05f285, e12af6b2 and f21c34ea). While any such
    // half-frozen group exists, nothing more freezes and nothing is written; the schedule needs reconciling first.
    // Only date stages were ever frozen one by one (an acceptance stage freezes when the schedule is set, and a task
    // confirmation freezes every stage on its task), so a date stage due at the schedule start beside the frozen
    // acceptance stage is not a half-frozen group.
    const isDate = (index: number) => saved.stages[index]?.trigger.kind === "date";
    const frozenAt = new Set(existing.filter(row => isDate(row.index)).map(row => row.at));
    if (facts.some(fact => fact.kind === "due" && isDate(fact.index) && frozenAt.has(fact.at) &&
      !existing.some(row => row.index === fact.index))) {
      throw new PaymentScheduleError("SCHEDULE_RECONCILE_CONFLICT");
    }
    // K5B-1 plan-check condition 1, kept in the projection's own order: count the extras the screen places before
    // this due fact (an approval at the same instant comes after the stage), plus the extras from before the schedule.
    // For a stage frozen as it becomes due that is every visible approval. For a date stage frozen later by a draft it
    // leaves out the extras approved since, and an approval an earlier-frozen stage did not count stays after it.
    const approvalIds = [...approvalTimes.filter(approval => saved.prior_approval_ids.includes(approval.id)).map(approval => approval.id),
      ...approvalsBeforeDue(facts, existing, now, indexes[0]!)];
    const pending = indexes.map(index => ({ index, at, countedApprovalIds: approvalIds }));
    const { amounts } = replayPaymentSchedule(total, saved.stages, facts, now, [...existing, ...pending]);
    const countedHash = createHash("sha256").update([...approvalIds].sort().join(",")).digest("hex");
    for (const index of indexes) {
      await client.query(`INSERT INTO app.v2_payment_stage_due
        (tenant_id,job_id,quote_revision_id,stage_index,command_id,due_at,amount_pence,counted_approval_ids)
        VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7,$8::uuid[])`, [...key, index, commandId, at, amounts[index], approvalIds]);
    }
    await appendAuditBatch(db, indexes.map(index => ({ id: randomUUID(), version: "audit.v1" as const,
      actorRef, eventType: "v2.billing_stage.due_frozen", subjectType: "job", subjectRef: key[1],
      payload: { references: { commandId, quoteRevisionId: key[2], stageIndex: String(index), countedApprovalsHash: countedHash },
        classifications: { action: "operational" as const } } })));
  }
}

const draftSelect = `SELECT d.stage_index AS "stageIndex", d.draft_no AS "draftNo", d.command_id AS "commandId",
    d.amount_pence AS "amountPence", d.counted_approval_ids::text[] AS "countedApprovalIds", d.request_digest AS "requestDigest",
    d.recorded_at AS "recordedAt", w.recorded_at AS "withdrawnAt", w.reason AS "withdrawReason",
    d.quote_revision_id AS "quoteRevisionId", q.net_pence AS "netPence",
    (SELECT json_agg(json_build_object('variationId', x.variation_id, 'description', x.description) ORDER BY x.created_at, x.id) FROM (
      -- One line per extra: its latest approved revision among this draft's counted approvals (desktop Codex P2 on
      -- f31ff4d), so a superseded revision is never listed and a later approval can't change a saved draft.
      SELECT DISTINCT ON (a.variation_id) a.variation_id, r.description, a.created_at, a.id FROM app.variation_approval a
      JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.id)=(a.tenant_id,a.job_id,a.revision_id)
      JOIN app.v2_payment_schedule s ON (s.tenant_id,s.job_id,s.quote_revision_id)=(d.tenant_id,d.job_id,d.quote_revision_id)
      -- Only extras the schedule did not already see are shared into its stages; the ones it saw when it was set belong
      -- to a later invoice. The same recorded ids decide the amounts, so a late-committing approval is listed too.
      WHERE (a.tenant_id,a.job_id)=(d.tenant_id,d.job_id) AND a.id = ANY(d.counted_approval_ids) AND NOT (a.id = ANY(s.prior_approval_ids))
      ORDER BY a.variation_id, a.revision DESC, a.created_at DESC, a.id DESC) x) AS extras
  FROM app.v2_stage_invoice_draft d
  JOIN app.quote_revision q ON (q.tenant_id,q.job_id,q.id)=(d.tenant_id,d.job_id,d.quote_revision_id)
  LEFT JOIN app.v2_stage_invoice_draft_withdrawal w
    ON (w.tenant_id,w.job_id,w.quote_revision_id,w.stage_index,w.draft_no)=(d.tenant_id,d.job_id,d.quote_revision_id,d.stage_index,d.draft_no)`;
const publicDraft = (row: DraftRow, allocations: ReadonlyMap<string, number>) => ({ stageIndex: row.stageIndex, draftNo: row.draftNo, commandId: row.commandId,
  amount: pounds(Number(row.amountPence)), countedApprovalIds: row.countedApprovalIds, madeAt: row.recordedAt.toISOString(),
  withdrawnAt: row.withdrawnAt?.toISOString() ?? null, withdrawReason: row.withdrawReason,
  extras: (row.extras ?? []).filter(extra => allocations.has(extra.variationId)).map(extra => extra.description), basis: "net" as const,
  label: "Draft · this is not a VAT invoice · not sent" as const });
const hasTask = (tasks: {scopeItemId: string; taskKey: string}[], scopeItemId: string, taskKey: string) =>
  tasks.some(task => task.scopeItemId === scopeItemId && task.taskKey === taskKey);
// PS-04: the task is planned, and (for an approved extra) at exactly the approved revision the builder was shown.
// A quoted item has no revision, so naming one is refused too.
const taskAtRevision = (tasks: {scopeItemId: string; taskKey: string; variationRevisionId?: string}[],
  scopeItemId: string, taskKey: string, named: string | undefined) => {
  const task = tasks.find(item => item.scopeItemId === scopeItemId && item.taskKey === taskKey);
  return task ? (task.variationRevisionId ?? null) === (named?.toLowerCase() ?? null) : false;
};
export type PaymentScheduleView = Awaited<ReturnType<PaymentScheduleRepository["read"]>>;
