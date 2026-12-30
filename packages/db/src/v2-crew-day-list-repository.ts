import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";
import type { CrewBriefContent } from "./v2-crew-brief-repository.js";
import { assertV2Recipient, captureV2Delivery } from "./v2-local-catcher.js";

/**
 * V2-E8: tomorrow's list for one crew record on one job, built only from the job's current D4 crew briefs (no
 * quote wording, price or value). It goes to the local practice catcher only, once per crew per job per day.
 */
export type CrewDayListTask = { trade: string; title: string; durationMinutes: number; accessWindow: string; proofNeeded: string[] };
export type CrewDayListState = "sent" | "ready" | "brief_out_of_date" | "no_practice_address";
export type CrewDayListCrew = { crewId: string; displayName: string; taskCount: number; state: CrewDayListState; sentAt: string | null };
/** trade is the plan's stored trade the brief was made for (it selects the brief's tasks). */
export type CrewDayListBrief = { trade: string; current: boolean; content: CrewBriefContent | null };
/** One task the current plan gives a firm crew record on the workday. */
export type CrewDayListPlannedTask = { scopeItemId: string; taskKey: string; trade: string; crewId: string };
export type CrewDayListCrewRecord = { crewId: string; displayName: string; phone: string; email: string | null };
type Planned = { crewId: string; tasks: CrewDayListTask[]; current: boolean; taskCount: number };

export class CrewDayListError extends Error {
  constructor(readonly code: "CREW_LIST_EDITOR_REQUIRED" | "CREW_LIST_TOO_EARLY" | "CREW_LIST_WORKDAY_UNKNOWN" | "CREW_LIST_SENDING_OFF") { super(code); }
}

/**
 * One entry per firm crew record the current plan gives a task on the workday. A brief task counts only when it is
 * one of those planned tasks (same scope item, task key, trade, crew and day), so a brief left behind by a change of
 * trade or crew neither adds a task nor holds the list. The list is held (not current) when a brief it uses is out
 * of date, or when the briefs don't hold every task the plan gives that crew.
 */
export function planCrewDayLists(briefs: readonly CrewDayListBrief[], crew: readonly CrewDayListCrewRecord[], workday: string,
  plannedTasks: readonly CrewDayListPlannedTask[]): Planned[] {
  const firmCrew = new Set(crew.map(member => member.crewId));
  const lists = new Map<string, Planned>();
  const planned = new Map<string, number>();
  const plannedKeys = new Set<string>();
  const key = (scopeItemId: string, taskKey: string, trade: string, crewId: string) => JSON.stringify([scopeItemId, taskKey, trade, crewId]);
  for (const task of plannedTasks) {
    if (!firmCrew.has(task.crewId)) continue;
    planned.set(task.crewId, (planned.get(task.crewId) ?? 0) + 1);
    plannedKeys.add(key(task.scopeItemId, task.taskKey, task.trade, task.crewId));
  }
  for (const brief of briefs) {
    for (const task of brief.content?.tasks ?? []) {
      if (!task.ownerRef || task.visit !== workday || !plannedKeys.has(key(task.scopeItemId, task.taskKey, brief.trade, task.ownerRef))) continue;
      const list = lists.get(task.ownerRef) ?? { crewId: task.ownerRef, tasks: [], current: true, taskCount: 0 };
      list.tasks.push({ trade: brief.content!.trade, title: task.title, durationMinutes: task.durationMinutes,
        accessWindow: brief.content!.accessWindow, proofNeeded: task.proofNeeded });
      list.current &&= brief.current;
      lists.set(task.ownerRef, list);
    }
  }
  for (const [crewId, count] of planned) if (!lists.has(crewId)) lists.set(crewId, { crewId, tasks: [], current: false, taskCount: count });
  for (const list of lists.values()) {
    const count = planned.get(list.crewId)!;
    if (count !== list.tasks.length) list.current = false;
    list.taskCount = count;
  }
  return [...lists.values()].sort((a, b) => a.crewId < b.crewId ? -1 : 1);
}

const hours = (minutes: number) => minutes % 60 ? `${minutes} min` : `${minutes / 60} h`;
const dayLabel = (date: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long",
  year: "numeric", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`)).replace(",", "");

/** The catcher message: the briefed tasks only, in brief order. */
export function crewDayListMessage(workday: string, tasks: readonly CrewDayListTask[]) {
  return ["Practice sandbox — synthetic data; nothing is sent or charged", `Your list for ${dayLabel(workday)}`,
    ...tasks.flatMap((task, index) => [`${index + 1}. ${task.title} (${task.trade}, ${hours(task.durationMinutes)})`,
      `   Access: ${task.accessWindow}`, ...task.proofNeeded.length ? [`   Photos needed: ${task.proofNeeded.join("; ")}`] : []])].join("\n");
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

export class CrewDayListRepository {
  constructor(private readonly pool: Pool) {}

  /** Sent lists on the job for the workday, by crew record. Read only. */
  sent(context: VerifiedTenantContext, jobId: string, workday: string): Promise<Map<string, string>> {
    return withTenant(this.pool, context, async ({ $client }) => {
      const { rowCount } = await $client.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2)", [context.tenantId, jobId]);
      if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
      const { rows } = await $client.query<{ crewId: string; sentAt: Date }>(`SELECT crew_id::text AS "crewId", sent_at AS "sentAt"
        FROM app.v2_crew_day_list WHERE (tenant_id, job_id, workday) = ($1, $2, $3::date)`, [context.tenantId, jobId, workday]);
      return new Map(rows.map(row => [row.crewId, row.sentAt.toISOString()]));
    });
  }

  /**
   * Sends each ready list once: a list already sent for that crew, job and day is left as it was, so a re-run (or a
   * race) sends nothing twice. Each send is one row, one audit event (hashes only) and one catcher capture.
   */
  async send(context: VerifiedTenantContext, jobId: string, sessionId: string, workday: string,
    lists: readonly { crewId: string; recipient: string; message: string }[]) {
    const sent = await withTenant(this.pool, context, async database => {
      const { $client } = database;
      const { rows: [actor] } = await $client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [sha(sessionId)]);
      if (!actor?.id) throw new CrewDayListError("CREW_LIST_EDITOR_REQUIRED");
      const { rowCount } = await $client.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2)", [context.tenantId, jobId]);
      if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
      const recorded: { crewId: string; recipient: string; message: string }[] = [];
      for (const list of lists) {
        assertV2Recipient(list.recipient);
        const { rows: [row] } = await $client.query<{ crewId: string }>(`INSERT INTO app.v2_crew_day_list
          (tenant_id, job_id, crew_id, workday, recipient, message, message_hash, actor_membership_id)
          VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING crew_id::text AS "crewId"`,
        [context.tenantId, jobId, list.crewId, workday, list.recipient, list.message, sha(list.message), actor.id]);
        if (row) recorded.push(list);
      }
      // AGENTS 5.4: the audit head is taken once, after every business write, so two sends can't deadlock on it.
      if (recorded.length) await appendAuditBatch(database, recorded.map(list => ({ id: randomUUID(), version: "audit.v1" as const,
        actorRef: `membership:${actor.id}`, eventType: "v2_crew_day_list.sent_to_catcher", subjectType: "job",
        subjectRef: jobId.toLowerCase(), payload: { references: { crewId: list.crewId, workday }, hashes: { message: sha(list.message) },
          classifications: { action: "operational" as const } } })));
      return recorded;
    });
    for (const list of sent) captureV2Delivery("v2.crew_day_list", list.recipient);
    return sent.map(list => list.crewId);
  }
}
