import type { Pool, PoolClient } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";
import { CrewAvailabilityRepository, crewAway, type CrewAvailability, type CrewAway } from "./v2-crew-availability-repository.js";
import type { WorkPlanTask } from "./v2-work-plan-edits.js";
import { WorkPlanError, WorkPlanRepository } from "./v2-work-plan-repository.js";

/** V2-E5A: the other job is named only by its own firm's title and the clashing date. */
export type PlanClash = { jobTitle: string; scheduledDate: string };
/** DF-3: away says the assigned crew member is off that day (a day off, or not one of their working days). */
/** H1 CL-08: unchecked names the firm's other jobs that book this task's crew record but whose plan couldn't be read,
 * so a clash with them is unknown ("clash check unavailable"), not ruled out. */
export type TaskClashes = { scopeItemId: string; taskKey: string; scheduledDate: string; clashes: PlanClash[];
  away?: CrewAway; unchecked?: string[] };
export type PlanClashes = { version: "v2-plan-clashes.v1"; jobId: string; tasks: TaskClashes[] };

type Booked = Pick<WorkPlanTask, "key" | "scopeItemId" | "scheduledDate" | "assigneeRef">;
export type OtherPlan = { jobId: string; jobTitle: string; tasks: readonly Booked[] };
/** H1 CL-08: another job that books some of this plan's crew records but whose plan couldn't be read. */
export type UncheckedPlan = { jobId: string; jobTitle: string; crew: readonly string[] };
/** H1 CL-08: the slots booked elsewhere, plus the crew records whose bookings on some other job are unknown. */
export type BookedElsewhere = { slots: string[]; uncheckedCrew: string[] };

/** DB-C12a: one crew record booked on two or more of the firm's jobs on one day. */
export type FirmClash = { crewId: string; crewName: string; date: string; jobs: { id: string; title: string }[] };
/**
 * DB-C12a: the double bookings from `from` to `until`. uncheckedCount is every job that may book crew in those days but wasn't
 * checked, because its plan couldn't be read or the read stopped at its limit; unchecked names the first of them. While it is
 * above 0 the screen must say so, and never "no clashes".
 */
export type FirmClashes = { version: "v2-firm-clashes.v1"; from: string; until: string; clashes: FirmClash[];
  unchecked: { id: string; title: string }[]; uncheckedCount: number };
/** What one firm read may cost, however many jobs a firm has: eight weeks of days, the soonest jobs first. */
export const firmClashLimits = { days: 56, jobs: 500, plans: 60, named: 20 };

const slot = (task: Booked) => task.assigneeRef && task.scheduledDate ? `${task.assigneeRef}/${task.scheduledDate}` : null;

/**
 * Pure. The "crewRef/date" slots on other jobs for the crew records `own` books, and for no one else, even when
 * another job also books people this plan doesn't.
 */
export function bookedSlots(own: readonly Booked[], others: readonly OtherPlan[]): string[] {
  const crew = new Set(own.flatMap(task => slot(task) ? [task.assigneeRef!] : []));
  return [...new Set(others.flatMap(other => other.tasks.flatMap(task =>
    task.assigneeRef && crew.has(task.assigneeRef) ? slot(task) ?? [] : [])))].sort();
}

/**
 * Pure matcher. A clash is the same crew record (assigneeRef) on the same date on another job.
 * The free-text `assignee` is never read, so two people with one name never clash and one
 * person typed two ways is never guessed at.
 */
export function matchPlanClashes(own: readonly Booked[], others: readonly OtherPlan[]): TaskClashes[] {
  const booked = new Map<string, Map<string, PlanClash>>();
  for (const other of others) {
    for (const task of other.tasks) {
      const key = slot(task);
      if (!key) continue;
      const jobs = booked.get(key) ?? new Map<string, PlanClash>();
      // One entry per other job, however many of its tasks share the slot.
      jobs.set(other.jobId, { jobTitle: other.jobTitle, scheduledDate: task.scheduledDate! });
      booked.set(key, jobs);
    }
  }
  return own.flatMap(task => {
    const jobs = booked.get(slot(task) ?? "");
    if (!jobs) return [];
    const clashes = [...jobs].sort(([a, x], [b, y]) => x.jobTitle.localeCompare(y.jobTitle) || (a < b ? -1 : 1))
      .map(([, clash]) => clash);
    return [{ scopeItemId: task.scopeItemId, taskKey: task.key, scheduledDate: task.scheduledDate!, clashes }];
  });
}

/**
 * Pure. DF-3: adds each booked task's away reason to the clash list. A task that clashes and is away keeps one row.
 * Crew with no availability set are never away.
 */
export function withAway(own: readonly Booked[], clashes: readonly TaskClashes[],
  availability: readonly Pick<CrewAvailability, "crewId" | "workingDays" | "daysOff">[]): TaskClashes[] {
  const byCrew = new Map(availability.map(row => [row.crewId, row]));
  const rows = new Map(clashes.map(row => [`${row.scopeItemId}/${row.taskKey}`, { ...row }]));
  for (const task of own) {
    if (!slot(task)) continue;
    const away = crewAway(byCrew.get(task.assigneeRef!.toLowerCase()), task.scheduledDate!);
    if (!away) continue;
    const key = `${task.scopeItemId}/${task.key}`;
    const row = rows.get(key) ?? { scopeItemId: task.scopeItemId, taskKey: task.key, scheduledDate: task.scheduledDate!, clashes: [] };
    rows.set(key, { ...row, away });
  }
  return [...rows.values()];
}

/**
 * Pure. H1 CL-08: adds, to each of this plan's booked tasks, the other jobs that book its crew record but couldn't be
 * read, so only those tasks say the clash check is unavailable. Tasks of other crew records are untouched.
 */
export function withUnchecked(own: readonly Booked[], clashes: readonly TaskClashes[], unchecked: readonly UncheckedPlan[]): TaskClashes[] {
  if (!unchecked.length) return [...clashes];
  const rows = new Map(clashes.map(row => [`${row.scopeItemId}/${row.taskKey}`, { ...row }]));
  for (const task of own) {
    if (!slot(task)) continue;
    const titles = unchecked.filter(plan => plan.crew.includes(task.assigneeRef!)).map(plan => plan.jobTitle)
      .sort((a, b) => a.localeCompare(b));
    if (!titles.length) continue;
    const key = `${task.scopeItemId}/${task.key}`;
    const row = rows.get(key) ?? { scopeItemId: task.scopeItemId, taskKey: task.key, scheduledDate: task.scheduledDate!, clashes: [] };
    rows.set(key, { ...row, unchecked: titles });
  }
  return [...rows.values()];
}

/**
 * Pure. DB-C12a: every crew record booked on more than one of these jobs on the same day, from `from` to `until`, soonest first. Several
 * tasks on one job on one day are one booking. Same rule as matchPlanClashes: the crew record and the date, never a typed name.
 */
export function matchFirmClashes(plans: readonly OtherPlan[], names: ReadonlyMap<string, string>, from: string, until: string): FirmClash[] {
  const booked = new Map<string, { crewId: string; date: string; jobs: Map<string, string> }>();
  for (const plan of plans) {
    for (const task of plan.tasks) {
      const key = slot(task);
      if (!key || task.scheduledDate! < from || task.scheduledDate! > until) continue;
      const entry = booked.get(key) ?? { crewId: task.assigneeRef!, date: task.scheduledDate!, jobs: new Map<string, string>() };
      entry.jobs.set(plan.jobId, plan.jobTitle);
      booked.set(key, entry);
    }
  }
  // A crew record without a name still clashes: the row says so in plain words instead of being dropped.
  return [...booked.values()].filter(entry => entry.jobs.size > 1).map(({ crewId, date, jobs }) => ({
    crewId, crewName: names.get(crewId.toLowerCase()) ?? "A crew member", date,
    jobs: [...jobs].map(([id, title]) => ({ id, title })).sort((a, b) => a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1)),
  })).sort((a, b) => a.date === b.date ? a.crewName.localeCompare(b.crewName) || (a.crewId < b.crewId ? -1 : 1) : a.date < b.date ? -1 : 1);
}

/**
 * The jobs `j` that can book crew, for every clash read: the signed-in firm's own (on top of row security), which also leaves
 * out jobs with no practice firm. A job books no one while it is lost, while its acceptance is cancelled (its plan is kept,
 * anchored to that acceptance) or while its work is closed. Accepting or reopening it makes it count again.
 */
const bookingJobs = `j.tenant_id = $1 AND j.practice_session_digest IS NOT NULL
        AND 'practice:' || j.practice_session_digest = app.current_firm_profile_key()
        AND j.status <> 'lost'
        AND (j.accepted_quote_version_id IS NOT NULL
          OR EXISTS (SELECT FROM app.job_activation a WHERE (a.tenant_id, a.job_id) = (j.tenant_id, j.id))
          OR NOT EXISTS (SELECT FROM app.quote_acceptance x WHERE (x.tenant_id, x.job_id) = (j.tenant_id, j.id)))
        AND COALESCE((SELECT w.kind FROM app.job_work_state_event w
          WHERE (w.tenant_id, w.job_id) = (j.tenant_id, j.id) AND w.kind IN ('closed', 'reopened')
          ORDER BY w.sequence DESC LIMIT 1), 'reopened') <> 'closed'`;

export class PlanClashRepository {
  private readonly plans: WorkPlanRepository;
  private readonly availability: CrewAvailabilityRepository;

  constructor(private readonly pool: Pool) {
    this.plans = new WorkPlanRepository(pool);
    this.availability = new CrewAvailabilityRepository(pool);
  }

  /**
   * Read-only. Never generates a plan, writes nothing and appends no audit event. DF-3 adds whether each task's
 * crew member is off that day, from the firm's own crew availability.
   * Other jobs are limited to the signed-in firm twice: by row security (v2_practice_firm)
   * and by the explicit firm key below, which also leaves out jobs with no practice firm.
   */
  async sameFirmClashes(context: VerifiedTenantContext, jobId: string): Promise<PlanClashes> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      const empty: PlanClashes = { version: "v2-plan-clashes.v1", jobId, tasks: [] };
      const own = await this.plans.readCurrentIn(client, context.tenantId, jobId);
      if (!own || !own.tasks.some(slot)) return empty;
      const found = await this.otherPlans(client, context.tenantId, jobId, own.tasks);
      if (!found) return empty;
      // DF-3: the firm's own availability for this plan's crew (row security keeps other firms' out).
      const crew = [...new Set(own.tasks.flatMap(task => slot(task) ? [task.assigneeRef!] : []))];
      const availability = await this.availability.listIn(client, crew.filter(id => /^[0-9a-f-]{36}$/iu.test(id)));
      return { ...empty, tasks: withUnchecked(own.tasks,
        withAway(own.tasks, matchPlanClashes(own.tasks, found.others), availability), found.unchecked) };
    });
  }

  /**
   * V2-E5 (Q106): every "crewRef/date" slot this job's crew records are booked in on the firm's other jobs,
   * on any date. Slots only: no other job's id, title or task, and only for crew records the given plan books.
   * The caller passes the plan it is checking, so the booking lookup and the check read one plan revision.
   * Read-only, under the same rules as above.
   */
  async bookedElsewhere(context: VerifiedTenantContext, jobId: string, own: readonly Booked[]): Promise<BookedElsewhere> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      const found = await this.otherPlans(client, context.tenantId, jobId, own);
      // H1 CL-08: a plan that couldn't be read makes only its own crew records unknown; never a whole-check failure.
      return { slots: bookedSlots(own, found?.others ?? []),
        uncheckedCrew: [...new Set(found?.unchecked.flatMap(plan => plan.crew) ?? [])].sort() };
    });
  }

  // The firm's other jobs that can book this plan's crew records, with their effective plans. Null when this
  // job books no one itself. H1 CL-08: a job whose plan can't be read is returned as unchecked, with the crew records
  // its edits name, and never fails the read of this job.
  private async otherPlans(client: PoolClient, tenantId: string, jobId: string, own: readonly Booked[]):
    Promise<{ others: OtherPlan[]; unchecked: UncheckedPlan[] } | null> {
    if (!own.some(slot)) return null;
    // Only a job with an edit naming one of this plan's crew records can book them, so the rest are not
    // read. Its effective plan is still read below, so a later reassignment or date move is respected.
    // The bookingJobs rule applies to the requested job, so a clash clears on both cards at once.
    const crew = [...new Set(own.flatMap(task => slot(task) ? [task.assigneeRef!] : []))];
    const { rows: booking } = await client.query<{ id: string; title: string; crew: string[] }>(`
      SELECT j.id, j.title, ARRAY(SELECT DISTINCT e.changes->>'assigneeRef' FROM app.v2_work_plan_edit e
          WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'assigneeRef' = ANY($2::text[])
          ORDER BY 1) AS crew
        FROM app.job j
      WHERE ${bookingJobs}
        AND EXISTS (SELECT FROM app.v2_work_plan_edit e
          WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'assigneeRef' = ANY($2::text[]))
      ORDER BY j.id
    `, [tenantId, crew]);
    // PostgreSQL answers ids in lower case; a valid mixed-case id names the same job.
    const ownId = jobId.toLowerCase();
    if (!booking.some(job => job.id === ownId)) return null;
    return this.effectivePlans(client, tenantId, booking.filter(job => job.id !== ownId));
  }

  /**
   * DB-C12a: the double bookings across the signed-in firm's jobs in the eight weeks from one day, for Today. Read-only: it never
   * makes a plan, writes nothing and appends no audit event. Each booking job's plan is read once, soonest first, up to the limits;
   * the jobs past them are counted as unchecked. The firm limits are the per-job check's.
   */
  async firmClashes(context: VerifiedTenantContext, from: string, limits = firmClashLimits): Promise<FirmClashes> {
    const until = new Date(Date.parse(`${from}T00:00:00Z`) + (limits.days - 1) * 86_400_000).toISOString().slice(0, 10);
    return withTenant(this.pool, context, async ({ $client: client }) => {
      const { rows: booking } = await client.query<{ id: string; title: string; crew: string[]; total: number }>(`
        SELECT j.id, j.title, count(*) OVER ()::int AS total, ARRAY(SELECT DISTINCT e.changes->>'assigneeRef' FROM app.v2_work_plan_edit e
            WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'assigneeRef' IS NOT NULL
            ORDER BY 1) AS crew
          FROM app.job j
        WHERE ${bookingJobs}
          AND EXISTS (SELECT FROM app.v2_work_plan_edit e
            WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'assigneeRef' IS NOT NULL)
          -- A task's day only ever comes from an edit, so a job with no edit to one of these days books no one on them.
          AND EXISTS (SELECT FROM app.v2_work_plan_edit e
            WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'scheduledDate' BETWEEN $2 AND $3)
        ORDER BY (SELECT min(e.changes->>'scheduledDate') FROM app.v2_work_plan_edit e
          WHERE (e.tenant_id, e.job_id) = (j.tenant_id, j.id) AND e.changes->>'scheduledDate' BETWEEN $2 AND $3), j.id
        LIMIT $4
      `, [context.tenantId, from, until, limits.jobs]);
      // Only a crew record two jobs name can be double booked, so a job sharing none of its crew is not read.
      const uses = new Map<string, number>();
      for (const job of booking) for (const crew of job.crew) uses.set(crew, (uses.get(crew) ?? 0) + 1);
      const shared = booking.filter(job => job.crew.some(crew => uses.get(crew)! > 1));
      const { others: plans, unchecked } = await this.effectivePlans(client, context.tenantId, shared.slice(0, limits.plans));
      // Any job past the scan's own limit could share a crew record, so every one of those counts as unchecked.
      const left = shared.slice(limits.plans), past = (booking[0]?.total ?? 0) - booking.length;
      const booked = [...new Set(plans.flatMap(plan => plan.tasks.flatMap(task => slot(task) ? [task.assigneeRef!.toLowerCase()] : [])))];
      const { rows: names } = await client.query<{ crewId: string; name: string }>(`
        SELECT DISTINCT ON (crew_id) crew_id::text AS "crewId", display_name AS name FROM app.v2_crew_contact
        WHERE crew_id::text = ANY($1::text[]) ORDER BY crew_id, revision DESC`, [booked]);
      return { version: "v2-firm-clashes.v1", from, until,
        clashes: matchFirmClashes(plans, new Map(names.map(row => [row.crewId, row.name])), from, until),
        unchecked: [...unchecked.map(plan => ({ id: plan.jobId, title: plan.jobTitle })), ...left.map(({ id, title }) => ({ id, title }))]
          .slice(0, limits.named),
        uncheckedCount: unchecked.length + left.length + past };
    });
  }

  // Each job's effective plan. H1 CL-08: one that can't be read is returned as unchecked, with the crew records its edits name.
  private async effectivePlans(client: PoolClient, tenantId: string, booking: readonly { id: string; title: string; crew: string[] }[]):
    Promise<{ others: OtherPlan[]; unchecked: UncheckedPlan[] }> {
    const others: OtherPlan[] = [], unchecked: UncheckedPlan[] = [];
    for (const job of booking) {
      // H1 CL-08: each other job's plan is read under its own savepoint, so a failed read (which aborts the statement)
      // rolls back only that read, and the rest of this check carries on in the same transaction.
      await client.query("SAVEPOINT v2_plan_clash_other");
      let plan: Awaited<ReturnType<WorkPlanRepository["readCurrentIn"]>>;
      try {
        plan = await this.plans.readCurrentIn(client, tenantId, job.id);
        await client.query("RELEASE SAVEPOINT v2_plan_clash_other");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT v2_plan_clash_other");
        // A plan made from another template is not this screen's plan, so it is left out, not an error.
        if (!(error instanceof WorkPlanError && error.code === "WORK_PLAN_TEMPLATE_UNAVAILABLE"))
          unchecked.push({ jobId: job.id, jobTitle: job.title, crew: job.crew });
        continue;
      }
      if (plan) others.push({ jobId: job.id, jobTitle: job.title, tasks: plan.tasks });
    }
    return { others, unchecked };
  }
}
