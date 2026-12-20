import { READINESS_RULE_REVISION, evaluateReadiness, nextWorkday, proposeResequence, type Jurisdiction,
  type ResequencePlan, type Truth } from "./readiness.js";

/**
 * V2-E4: the afternoon check. For each task planned for the next workday it says ready, blocked or
 * waiting, with plain reasons, and proposes at most one same-crew swap. Pure and read-only: it never
 * changes a date. Unknown is never ready, and weather is left out entirely (no adapter is wired).
 */
export type AfternoonCheckTask = Readonly<{
  scopeItemId: string; taskKey: string; title: string; scheduledDate: string | null;
  dependsOn: readonly Readonly<{ scopeItemId: string; taskKey: string }>[];
  /** The firm crew record (assigneeRef) if set; free text counts as named crew but never matches for a swap. */
  crewRef: string | null; crewNamed: boolean;
  /** What the plan's template says the task uses (such as primer). With no material lines for its scope item, stock is unknown. */
  materialNeeds: readonly string[];
  /** The quote's room for this task's scope item, if the quote is laid out in rooms. A label only: it changes no assessment. */
  room?: string | null;
}>;
export type AfternoonCheckMaterial = Readonly<{ scopeItemId: string; product: string | null;
  requiredPacks: string | null; availablePacks: string }>;
export type AfternoonCheckFactKind = "customer_choice" | "merchant_delivery_date" | "crew_availability" | "access";
export type AfternoonCheckFact = Readonly<{
  kind: AfternoonCheckFactKind; status: "open" | "answered" | "cancelled" | "out_of_date";
  scopeItemId: string | null; taskKey: string | null; label: string;
  /** Only the parts of an answer that can say "no". */
  answer: Readonly<{ available?: boolean; deliveryDate?: string }> | null;
}>;
export type AfternoonCheckCalendar = Readonly<{ state: "known"; jurisdiction: Jurisdiction; holidays: readonly string[];
  from: string; through: string }> | Readonly<{ state: "unknown" }>;
export type AfternoonCheckInput = Readonly<{
  version: "afternoon-check-input.v1"; tenantId: string; jobId: string;
  /** The builder's local calendar date when the check runs. */
  today: string; evaluatedAt: string; planVersion: number;
  calendar: AfternoonCheckCalendar;
  tasks: readonly AfternoonCheckTask[];
  /**
   * The builder's latest progress per task id (scopeItemId/taskKey): Done is true, Blocked is false, absent is unknown.
   * It counts for the task itself as well as for the tasks that wait on it.
   */
  completed: Readonly<Record<string, Truth>>;
  materials: readonly AfternoonCheckMaterial[];
  facts: readonly AfternoonCheckFact[];
  /**
   * V2-E5 (Q106): "crewRef/date" slots in which this job's crew records are booked on the firm's other jobs.
   * Slots only: the check never learns which job, so it can only say clash or no clash.
   */
  bookedElsewhere: readonly string[];
  /**
   * H1 CL-08: crew records booked on another of the firm's jobs whose plan couldn't be read, so their bookings there
   * are unknown. Their tasks say the clash check is unavailable instead of "no clash"; nothing else changes.
   */
  uncheckedCrew?: readonly string[];
}>;
export type AfternoonCheckSwap = Readonly<{ withScopeItemId: string; withTaskKey: string; withTitle: string; fromDate: string;
  toDate: string; planVersion: number }>;
export type AfternoonCheckState = "ready" | "blocked" | "waiting" | "done";
export type AfternoonCheckRow = Readonly<{ scopeItemId: string; taskKey: string; title: string; room?: string;
  state: AfternoonCheckState; reasons: readonly string[]; swap?: AfternoonCheckSwap;
  /** Whether the task's crew record is booked on another of the firm's jobs that day. Free-text crew never clashes. */
  crewClash: "clash" | "no clash" | "unknown" }>;
export type AfternoonCheck = Readonly<{ version: "v2-afternoon-check.v1"; jobId: string; planVersion: number;
  workday: string; calendar: "known" | "unknown"; calendarName: string | null; tasks: readonly AfternoonCheckRow[] }>;

const CALENDAR_NAMES: Record<Jurisdiction, string> = {
  "england-and-wales": "England and Wales calendar", scotland: "Scotland calendar",
  "northern-ireland": "Northern Ireland calendar",
};
const FACT_WORDS: Record<AfternoonCheckFactKind, string> = {
  merchant_delivery_date: "Waiting for a delivery date", crew_availability: "Waiting to hear crew availability",
  access: "Waiting to confirm access", customer_choice: "Waiting for a customer choice",
};
const idOf = (scopeItemId: string, taskKey: string) => `${scopeItemId}/${taskKey}`;
const bookedOn = (input: AfternoonCheckInput, crewRef: string | null, date: string) =>
  crewRef !== null && input.bookedElsewhere.includes(`${crewRef}/${date}`);
export const CREW_CLASH_REASON = "Crew booked on another job that day";
const packs = (value: string) => Number(BigInt(value));
export const RECORDED_DONE_REASON = "Already recorded as done";
export const RECORDED_BLOCKED_REASON = "Recorded as blocked on site";
const ownProgress = (input: AfternoonCheckInput, task: AfternoonCheckTask): Truth => {
  const recorded = input.completed[idOf(task.scopeItemId, task.taskKey)];
  return recorded === true || recorded === false ? recorded : "unknown";
};

type Assessment = { blocked: string[]; waiting: string[]; plan: ResequencePlan; ready: boolean };

function assess(input: AfternoonCheckInput, task: AfternoonCheckTask, workday: string): Assessment {
  const byId = new Map(input.tasks.map(item => [idOf(item.scopeItemId, item.taskKey), item]));
  const blocked: string[] = [], waiting: string[] = [];
  // The task's own record: Blocked on site blocks it until the builder records Done (or Changed, which clears it).
  if (ownProgress(input, task) === false) blocked.push(RECORDED_BLOCKED_REASON);
  // Predecessors: a recorded "no", or one planned for the workday or later (or not planned), cannot be done
  // in time, so it blocks. One planned earlier with no done record is an open question.
  const predecessors = task.dependsOn.map(dep => {
    const id = idOf(dep.scopeItemId, dep.taskKey), before = byId.get(id);
    const recorded = input.completed[id];
    let complete: Truth = recorded === true || recorded === false ? recorded : "unknown";
    if (complete !== true && (!before?.scheduledDate || before.scheduledDate >= workday)) complete = false;
    const name = before?.title ?? dep.taskKey;
    if (complete === false) {
      blocked.push(recorded === false ? `${name} is not done`
        : before?.scheduledDate ? `${name} is planned for ${before.scheduledDate}` : `${name} has no date yet`);
    } else if (complete === "unknown") waiting.push(`Not recorded as done yet: ${name}`);
    return { taskId: id, complete };
  });
  // Materials for this scope item: a known shortfall blocks; a pack count not worked out yet is unknown.
  let required = 0, landed = 0;
  const lines = input.materials.filter(item => item.scopeItemId === task.scopeItemId);
  // A task that uses materials, on a scope item with no material lines at all, has stock nobody has worked out.
  if (lines.length === 0 && task.materialNeeds.length > 0) waiting.push(`Materials not listed yet: ${task.materialNeeds.join(", ")}`);
  for (const line of lines) {
    const name = line.product ?? "a material";
    if (line.requiredPacks === null) { waiting.push(`Pack count not worked out yet for ${name}`); continue; }
    const need = packs(line.requiredPacks), have = packs(line.availablePacks);
    required += need; landed += Math.min(have, need);
    if (have < need) blocked.push(`${need - have} ${need - have === 1 ? "pack" : "packs"} of ${name} still needed`);
  }
  const crew: Truth = task.crewRef || task.crewNamed ? true : false;
  if (crew === false) blocked.push("No crew assigned");
  // The crew can't be on two jobs at once: a clash on the workday blocks, whichever job it is.
  if (bookedOn(input, task.crewRef, workday)) blocked.push(CREW_CLASH_REASON);
  // Facts tied to this task, its scope item, or the whole job (no scope item, such as who lets the crew in).
  // Answered facts are known: only an answered "no" blocks. A fact marked out of date can still be answered, so it is
  // unresolved and holds the task like an open one.
  let access: Truth = true;
  const unresolved = (fact: AfternoonCheckFact) => fact.status === "open" || fact.status === "out_of_date";
  const related = input.facts.filter(fact => (fact.scopeItemId === null || fact.scopeItemId === task.scopeItemId)
    && (fact.taskKey === null || fact.taskKey === task.taskKey));
  for (const fact of related) {
    if (unresolved(fact)) {
      waiting.push(`${FACT_WORDS[fact.kind]}: ${fact.label}${fact.status === "out_of_date" ? " (marked out of date)" : ""}`);
      if (fact.kind === "access") access = "unknown";
    } else if (fact.status === "answered") {
      if (fact.kind === "crew_availability" && fact.answer?.available === false) blocked.push(`Crew not available: ${fact.label}`);
      if (fact.kind === "merchant_delivery_date" && fact.answer?.deliveryDate && fact.answer.deliveryDate > workday) {
        blocked.push(`Delivery due ${fact.answer.deliveryDate}: ${fact.label}`);
      }
    }
  }
  const openCrew = related.some(fact => unresolved(fact) && fact.kind === "crew_availability");
  const readiness = evaluateReadiness({ version: "readiness-input.v1", taskId: idOf(task.scopeItemId, task.taskKey),
    taskRevision: Math.max(1, input.planVersion), ruleRevision: READINESS_RULE_REVISION, predecessors,
    material: { requiredUnits: required, landedUnits: landed }, access, crew: openCrew ? "unknown" : crew,
    weather: null, evaluatedAt: input.evaluatedAt });
  const ready = readiness.ready && blocked.length === 0 && waiting.length === 0;
  const plan: ResequencePlan = { scope: { tenantId: input.tenantId, jobId: input.jobId, taskId: idOf(task.scopeItemId, task.taskKey) },
    status: "confirmed", plannedDate: task.scheduledDate ?? "", predecessors, edges: [],
    material: { requiredUnits: required, landedUnits: ready ? required : landed },
    access: ready ? true : access === true && waiting.length === 0 ? true : "unknown",
    crew: ready ? true : task.crewRef ? true : "unknown" };
  return { blocked, waiting, plan, ready };
}

/** The tasks that depend on this one, directly or through other tasks (each once, cycles tolerated). */
function dependentsOf(tasks: readonly AfternoonCheckTask[], root: AfternoonCheckTask): AfternoonCheckTask[] {
  const found = new Set<AfternoonCheckTask>();
  const queue = [root];
  for (let current = queue.shift(); current; current = queue.shift()) {
    const parent = current;
    for (const task of tasks) {
      if (task === root || found.has(task)) continue;
      if (task.dependsOn.some(dep => dep.scopeItemId === parent.scopeItemId && dep.taskKey === parent.taskKey)) {
        found.add(task); queue.push(task);
      }
    }
  }
  return [...found];
}

export function afternoonCheck(input: AfternoonCheckInput): AfternoonCheck {
  if (input.version !== "afternoon-check-input.v1") throw new Error("INVALID_AFTERNOON_CHECK_INPUT");
  const base = { version: "v2-afternoon-check.v1" as const, jobId: input.jobId, planVersion: input.planVersion };
  const calendar = input.calendar;
  let workday: string | null = null;
  if (calendar.state === "known") {
    const next = nextWorkday(input.today, calendar.jurisdiction, { "england-and-wales": [], scotland: [],
      "northern-ireland": [], [calendar.jurisdiction]: calendar.holidays });
    // A workday outside the calendar's range is not known to be a workday.
    if (input.today >= calendar.from && next <= calendar.through) workday = next;
  }
  // Without a known calendar the next weekday is only a guess at "tomorrow": every task on it waits.
  const known = workday !== null;
  const day = workday ?? nextWorkday(input.today, "england-and-wales", { "england-and-wales": [], scotland: [], "northern-ireland": [] });
  const tomorrow = input.tasks.filter(task => task.scheduledDate === day);
  const assessed = new Map(input.tasks.map(task => [idOf(task.scopeItemId, task.taskKey), assess(input, task, day)]));
  const rows = tomorrow.map(task => {
    const result = assessed.get(idOf(task.scopeItemId, task.taskKey))!;
    // A task already recorded Done needs nothing tomorrow: it is neither ready nor blocked, and is never swapped.
    const done = ownProgress(input, task) === true;
    const state: AfternoonCheckState = done ? "done" : !known ? "waiting" : result.blocked.length ? "blocked"
      : result.waiting.length ? "waiting" : "ready";
    let swap: AfternoonCheckSwap | undefined;
    if (known && (state === "blocked" || state === "waiting") && task.crewRef) {
      // Every task that depends on this one, directly or through others: moving this task to the partner's date
      // must leave each dated one still after it, or the swap would put a task before its own predecessor.
      // An undated dependent is not planned yet, so nothing is put before it.
      const dependents = dependentsOf(input.tasks, task);
      // Same job, same crew record, scheduled later, and ready on its own terms (assessed against the workday).
      // A partner already recorded Done has nothing left to bring forward.
      const others = input.tasks.filter(other => other !== task && other.crewRef === task.crewRef
        && other.scheduledDate !== null && other.scheduledDate > day && ownProgress(input, other) !== true
        // The task moves to the partner's date: its crew must not be booked elsewhere then.
        && !bookedOn(input, task.crewRef, other.scheduledDate)
        && dependents.every(after => after !== other && (after.scheduledDate === null || after.scheduledDate > other.scheduledDate!)))
        .map(other => {
          const candidate = assessed.get(idOf(other.scopeItemId, other.taskKey))!;
          return { ...candidate.plan, crew: candidate.ready ? true as const : "unknown" as const,
            access: candidate.ready ? true as const : "unknown" as const };
        });
      const edges = input.tasks.flatMap(item => item.dependsOn.map(dep => ({
        taskId: idOf(item.scopeItemId, item.taskKey), dependsOnTaskId: idOf(dep.scopeItemId, dep.taskKey) })));
      const blockedPlan = { ...result.plan, crew: true as const, edges };
      const [best] = proposeResequence(blockedPlan, others);
      if (best) {
        const other = input.tasks.find(item => idOf(item.scopeItemId, item.taskKey) === best.taskId)!;
        swap = { withScopeItemId: other.scopeItemId, withTaskKey: other.taskKey, withTitle: other.title, fromDate: best.fromDate,
          toDate: best.toDate, planVersion: input.planVersion };
      }
    }
    return { scopeItemId: task.scopeItemId, taskKey: task.taskKey, title: task.title, ...(task.room && { room: task.room }), state,
      reasons: done ? [RECORDED_DONE_REASON] : [...known ? [] : ["Workday calendar unknown"], ...result.blocked, ...result.waiting],
      ...(swap && { swap }),
      crewClash: bookedOn(input, task.crewRef, day) ? "clash" as const
        : task.crewRef !== null && input.uncheckedCrew?.includes(task.crewRef) ? "unknown" as const : "no clash" as const };
  });
  return { ...base, workday: day, calendar: known ? "known" : "unknown",
    calendarName: known && calendar.state === "known" ? CALENDAR_NAMES[calendar.jurisdiction] : null, tasks: rows };
}
