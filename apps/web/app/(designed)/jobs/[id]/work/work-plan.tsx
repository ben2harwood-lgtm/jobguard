"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Empty, Note, Tag, shortDate } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { CrewAddForm, CrewProvider, awayOn, useCrewContacts } from "../../../crew/crew-contacts";
import { PlanClashWarning, awayFor, clashesFor, uncheckedFor, usePlanClashes } from "./plan-clash-warning";

// Sent after a task edit is saved, so other cards on the Work tab (the crew briefs) reread the plan.
export const PLAN_SAVED_EVENT = "v2-plan-saved";

/** CW-06: a task's time in plain words ("4 hours", "Half a day"), never a count of minutes over an hour. */
export function taskTime(minutes: number): string {
  if (minutes === 240) return "Half a day";
  if (minutes === 480) return "A day";
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  const hourText = hours === 1 ? "1 hour" : `${hours} hours`;
  if (!hours) return `${minutes} min`;
  return rest ? `${hourText} ${rest} min` : hourText;
}

// The work-plan route's JSON, as this card reads it. Client code keeps server packages out.
type Task = {
  key: string; scopeItemId: string; title: string; trade: string; durationMinutes: number; position: number;
  scheduledDate?: string | null; assignee?: string | null; assigneeRef?: string | null; needsReview?: true;
};
type PlanView = {
  state: "draft" | "accepted" | "live"; tasks: Task[]; quoteRevisionId: string; version: number;
  // CW-06: the quote line (or approved extra) each task is for, by scope item.
  lines?: Record<string, string>;
  changes: { added: Task[]; changed: { before: Task; after: Task }[]; removed: Task[] };
  acceptanceCancelled: boolean;
  unplanned: { scopeItemId: string; title: string; key: string }[];
  // Approved extras: the approved variation revision each scope item was planned from.
  variationRevisions?: Record<string, string>;
  // V2-SQ-F: trades.v1 durations are round defaults, labelled as typical times.
  templateKey?: string;
  // Approved extras the plan can't place; each shows under "Not planned yet" with its reason.
  extrasNotPlanned?: NotPlannedExtra[];
};
export type NotPlannedExtra = { scopeItemId: string; title: string; reason: "omission" | "direction_unknown"; planningDropped: boolean };

/** Why an approved extra is not in the plan, in plain words. */
export function notPlannedReason(item: Pick<NotPlannedExtra, "reason" | "planningDropped">): string {
  if (item.reason === "omission") return item.planningDropped
    ? "Became an omission, so it was taken out of the plan"
    : "Approved omission: it removes work, so there is nothing to plan";
  // The plan reads direction from the sign of the approved price, so a £0 extra can't be placed until a priced revision is approved.
  return item.planningDropped
    ? "Approved at £0, so it was taken out of the plan: approve a priced revision to plan it"
    : "Approved at £0, so the plan cannot tell if it adds or removes work: approve a priced revision to plan it";
}
type TaskChanges = Partial<Pick<Task, "position" | "durationMinutes" | "trade" | "scheduledDate" | "assignee" | "assigneeRef">>;
type EditableTask = Pick<Task, "title" | "key" | "scopeItemId"> &
  Partial<Pick<Task, "trade" | "position" | "durationMinutes" | "scheduledDate" | "assignee" | "assigneeRef">>;
// `read` marks a failed plan read, which the next good read clears; a save's problem stays until the user acts.
type Problem = { message: string; reload?: boolean; read?: true };
// V2-C9: the read never makes the plan; until "Make the plan" is pressed it answers planMade: false.
type PlanRead = PlanView | { planMade: false };
const made = (view: PlanRead): view is PlanView => !("planMade" in view) || view.planMade !== false;

class PlanRequestError extends Error {
  constructor(code: string, readonly status: number) { super(code); }
}
// A refusal (signed out, another firm, no such job) is not a passing outage: the card must not keep showing the plan.
const refused = (error: unknown) => error instanceof PlanRequestError && error.status < 500;

async function requestPlan<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    ...(body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new PlanRequestError(data.code, response.status);
  return data;
}

// The assignee goes only when the user changed it, so a linked crew member stays assigned.
// V2-C3C-UI: a crew member picked in the crew picker goes as assigneeRef, which replaces free text;
// a task has one assignment, so the two are never sent together. No picker in the form means no crew change.
export function editFields(fields: FormData, task: EditableTask): TaskChanges {
  const assignee = String(fields.get("assignee") ?? "").trim();
  const crew = fields.has("assigneeRef") ? String(fields.get("assigneeRef")) : undefined;
  const typed = assignee !== (task.assignee ?? "").trim();
  return {
    position: Number(fields.get("position")),
    trade: String(fields.get("trade")).trim(),
    durationMinutes: Number(fields.get("duration")),
    scheduledDate: String(fields.get("day")) || null,
    ...(crew && crew !== task.assigneeRef ? { assigneeRef: crew }
      : typed ? { assignee: assignee || null }
      : crew === "" && task.assigneeRef ? { assigneeRef: null } : {}),
  };
}

// The firm's crew, read once and shared with "Your crew", so someone added here is offered at once.
export function CrewPicker({ assigneeRef, disabled, day = "" }: { assigneeRef?: string | null | undefined; disabled: boolean;
  day?: string }) {
  const { crew, availability, failed, complete, reload } = useCrewContacts();
  const [selected, setSelected] = useState(assigneeRef ?? "");
  const [adding, setAdding] = useState(false);
  // An assigned crew member is shown even while the list loads or has failed (pre-review P2), never "No crew member".
  const unknown = assigneeRef && !crew?.some(contact => contact.crewId === assigneeRef);
  return <div className="crew-picker form">
    {/* Disabled until the full crew has loaded, so a partial list never clears a crew assignment. */}
    <label>Crew member<select name="assigneeRef" value={selected} disabled={disabled || !complete}
      onChange={event => setSelected(event.currentTarget.value)}>
      <option value="">No crew member (type a name below)</option>
      {crew?.map(contact => <option key={contact.crewId} value={contact.crewId}>{contact.displayName} · {contact.trade}</option>)}
      {unknown && <option value={assigneeRef}>Crew member assigned</option>}
    </select></label>
    {/* Desktop Codex P2 (04c7fa275): a disabled select is left out of the form, so someone added here while the
        list is still loading (or failed) is carried by a hidden field instead, and the task save includes them. */}
    {!disabled && !complete && selected !== (assigneeRef ?? "") && <input type="hidden" name="assigneeRef" value={selected}/>}
    {/* DF-3: a warning only, while picking; the task still saves. */}
    <CrewAwayNote away={selected ? awayOn(availability?.find(row => row.crewId === selected), day) : null}/>
    {failed && <p role="status">Your crew could not load. The task keeps its crew member.{" "}
      <button type="button" className="btn small" onClick={reload}>Try again</button></p>}
    {adding
      ? <CrewAddForm onSaved={contact => { setSelected(contact.crewId); setAdding(false); }} onCancel={() => setAdding(false)}/>
      : <div className="form-actions"><button type="button" className="btn small" disabled={disabled} onClick={() => setAdding(true)}>Add someone</button></div>}
  </div>;
}

function CrewAwayNote({ away }: { away: "day_off" | "not_working_day" | null }) {
  if (!away) return null;
  return <p role="note" data-testid="crew-away-note">{away === "day_off" ? "They have that day off." :
    "That isn't one of their working days."} You can still give them the task.</p>;
}

// The crew member's name on a task, from the shared crew list.
function CrewName({ crewId }: { crewId: string }) {
  const { crew } = useCrewContacts();
  return <>{crew?.find(contact => contact.crewId === crewId)?.displayName ?? "Crew member assigned"}</>;
}

// An approved extra's edit names the approved revision it was planned from.
// The expected version is the one the form opened on, so a later re-read cannot hide another edit.
// The approved revision is the one the form opened on too, so an approval that lands while it is open is refused as stale.
export function editCommand(plan: PlanView, task: EditableTask, changes: TaskChanges, expectedVersion = plan.version,
  variationRevisionId = plan.variationRevisions?.[task.scopeItemId]) {
  return { version: "work-plan-edit.v1", quoteRevisionId: plan.quoteRevisionId,
    expectedVersion, taskKey: task.key, scopeItemId: task.scopeItemId, changes,
    ...(variationRevisionId && { variationRevisionId }) } as const;
}

function TaskForm({ task, positions, busy, save, cancel }: {
  task: EditableTask; positions: number; busy: boolean;
  save: (changes: TaskChanges) => void; cancel: () => void;
}) {
  const [day, setDay] = useState(task.scheduledDate ?? "");
  return <form className="form" onSubmit={event => { event.preventDefault(); save(editFields(new FormData(event.currentTarget), task)); }}>
    <fieldset disabled={busy} className="field-pair" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <label>Trade<input name="trade" defaultValue={task.trade} maxLength={100} required/></label>
      <label>Position<select name="position" defaultValue={task.position ?? positions}>
        {Array.from({ length: positions }, (_, i) => <option key={i}>{i + 1}</option>)}
      </select></label>
      <label>Duration (minutes)<input name="duration" type="number" min={1} max={2147483647} defaultValue={task.durationMinutes} required/></label>
      <label>Day<input name="day" type="date" defaultValue={task.scheduledDate ?? ""} onChange={event => setDay(event.currentTarget.value)}/></label>
      <label>Assignee<input name="assignee" defaultValue={task.assignee ?? ""} maxLength={100}
        placeholder={task.assigneeRef ? "Crew member assigned" : undefined}/></label>
    </fieldset>
    <CrewPicker assigneeRef={task.assigneeRef} disabled={busy} day={day}/>
    <div className="form-actions">
      <button type="button" className="btn" onClick={cancel} disabled={busy}>Cancel</button>
      <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save task"}</button>
    </div>
  </form>;
}

const taskId = ({ scopeItemId, key }: EditableTask) => `${scopeItemId}/${key}`;

/** CW-23: the first weekday after today, as YYYY-MM-DD in London, the "Start on" day a suggestion offers first. */
export function nextWeekday(now: Date = new Date()): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const day = new Date(`${today}T12:00:00Z`);
  do day.setUTCDate(day.getUTCDate() + 1); while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return day.toISOString().slice(0, 10);
}

/** CW-23: what the builder sees after "Suggest days". Says when bank holidays could not be checked for every day. */
export function suggestedNotice(count: number, holidays: { checked: boolean; through: string | null } = { checked: true, through: null }): string {
  if (!count) return "Every task already has a day. Nothing was changed.";
  const unchecked = holidays.checked ? ""
    : holidays.through ? ` Bank holidays are only known up to ${shortDate(holidays.through)}, so check any day after that.`
    : " Bank holidays could not be checked, so check the days. Change any that fall on a bank holiday.";
  return `${count === 1 ? "1 task has" : `${count} tasks have`} a suggested day. Change any day with Edit task. Nothing was sent.${unchecked}`;
}

// CW-23: "Suggest days" fills each task with no day from its time and order, starting on the day the builder picks.
function SuggestDays({ busy, suggest }: { busy: boolean; suggest: (startDate: string) => void }) {
  const [start, setStart] = useState(nextWeekday);
  return <form className="card-body form" data-testid="suggest-days" onSubmit={event => { event.preventDefault(); if (start) suggest(start); }}>
    <p>Some tasks have no day yet. Pick when work can start and we'll fill in the days from each task's time, Monday to Friday, skipping the bank holidays we know.</p>
    <fieldset disabled={busy} className="field-pair" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <label>Start on<input name="start" type="date" required value={start} onChange={event => setStart(event.currentTarget.value)}/></label>
    </fieldset>
    <div className="form-actions"><button className="btn" style={{ minHeight: 48 }} disabled={busy || !start}>{busy ? "Suggesting…" : "Suggest days"}</button></div>
  </form>;
}
const stages = { draft: "Draft plan", accepted: "Accepted plan", live: "Live plan" };

export function WorkPlan({ jobId }: { jobId: string }) {
  const jobPath = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}`;
  const path = `${jobPath}/work-plan`;
  const [plan, setPlan] = useState<PlanView | null | undefined>(undefined);
  // The open task form, with the plan version and approved revision it was opened on.
  const [editing, setEditing] = useState<{ id: string; version: number; revision: string | undefined } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [unmade, setUnmade] = useState(false);
  // E5A: a failed re-read on return keeps the card (and any open task form) as it was, marked out of date.
  const [outOfDate, setOutOfDate] = useState(false);
  const loaded = useRef(false);
  const inFlight = useRef(false);
  const editReplay = useRef<{ payload: string; commandId: string }>(null);
  const activationId = useRef<string>(null);

  // Each read takes a number; only the newest read may replace the card.
  const reads = useRef(0);
  const show = useCallback((view: PlanRead) => {
    loaded.current = true;
    setOutOfDate(false);
    setProblem(current => current?.read ? null : current);
    setUnmade(!made(view));
    setPlan(made(view) ? view : null);
  }, []);
  const readPlan = useCallback(async () => {
    const read = ++reads.current;
    const view = await requestPlan<PlanRead>(path);
    return { view, current: read === reads.current };
  }, [path]);
  // Resolves false only when this read failed and no newer read has started.
  const refresh = useCallback((onReturn = false) => {
    const read = reads.current + 1;
    return readPlan().then(({ view, current }) => {
      if (current) show(view);
      return true;
    }).catch(error => {
      if (read !== reads.current) return true;
      if (error instanceof PlanRequestError && error.message === "QUOTE_REVISION_NOT_FOUND") { loaded.current = true; setUnmade(false); setPlan(null); return true; }
      // E5A: an outage on return keeps the card and any open form; a refusal clears them.
      if (onReturn && loaded.current && !refused(error)) setOutOfDate(true);
      else {
        if (refused(error)) { loaded.current = false; setEditing(null); setPlan(undefined); setOutOfDate(false); }
        setProblem({ message: "The plan could not open. Your job is unchanged. Reload the page to try again.", reload: true, read: true });
      }
      return false;
    });
  }, [readPlan, show]);

  useEffect(() => {
    void refresh();
    return () => { reads.current++; };
  }, [refresh]);
  const refreshOnReturn = useCallback(() => refresh(true), [refresh]);
  const clashView = usePlanClashes(jobId, plan, refreshOnReturn); // E5A: one clash read per plan read

  // Quote saves and lifecycle changes in the workspace below change the plan's source.
  useEffect(() => {
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
      if (id === jobId) void refresh();
    };
    const names = [JOB_SAVED_EVENT, "job-lifecycle-changed"];
    names.forEach(name => window.addEventListener(name, changed));
    return () => names.forEach(name => window.removeEventListener(name, changed));
  }, [jobId, refresh]);

  // An open task form belongs to the quote revision it was opened on.
  const revision = plan?.quoteRevisionId;
  useEffect(() => { setEditing(null); }, [revision]);

  function reload() {
    window.location.reload();
  }

  async function save(task: EditableTask, changes: TaskChanges) {
    if (!plan || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice("");
    const opened = editing?.id === taskId(task) ? editing : null;
    const command = editCommand(plan, task, changes, opened?.version ?? plan.version,
      opened ? opened.revision : plan.variationRevisions?.[task.scopeItemId]);
    const payload = JSON.stringify(command);
    if (editReplay.current?.payload !== payload) editReplay.current = { payload, commandId: crypto.randomUUID() };
    try {
      await requestPlan(path, { ...command, commandId: editReplay.current.commandId });
      editReplay.current = null;
      setEditing(null);
      setNotice("Task saved.");
      window.dispatchEvent(new CustomEvent(PLAN_SAVED_EVENT, { detail: { jobId } }));
      try {
        const { view, current } = await readPlan();
        if (current) show(view);
      } catch {
        setProblem({ message: "The task was saved, but the updated plan could not open. Reload the page to see it.", reload: true, read: true });
      }
    } catch (error) {
      const stale = error instanceof PlanRequestError && error.message === "WORK_PLAN_VERSION_CONFLICT";
      setProblem(stale
        ? { message: "The plan changed since you opened it. This edit was not saved.", reload: true }
        : { message: "The task save could not be confirmed. Try saving again." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function switchLive() {
    if (!plan || plan.state !== "accepted" || plan.acceptanceCancelled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice("");
    activationId.current ??= crypto.randomUUID();
    try {
      await requestPlan(`${jobPath}/quotes/activation`, {
        version: "practice-activation-command.v1", commandId: activationId.current, scenario: "no_charge",
      });
      const { view, current } = await readPlan();
      if (current) show(view);
      window.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId }));
    } catch {
      setProblem({ message: "Switch live could not be confirmed. Reload the plan to check its status.", reload: true });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function makePlan() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice("");
    try {
      const view = await requestPlan<PlanView>(`${path}/make`, { version: "work-plan-make-command.v1" });
      reads.current++;
      show(view);
      if (view.tasks.some(task => task.scheduledDate)) {
        setNotice("Check the suggested days, including bank holidays. Use Edit task to change a day. Nothing was sent.");
      }
      // The crew briefs offer trades only once the plan exists, so tell them it now does.
      window.dispatchEvent(new CustomEvent(PLAN_SAVED_EVENT, { detail: { jobId } }));
    } catch {
      setProblem({ message: "The plan could not be made. Your job is unchanged. Try again." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function suggestDays(startDate: string) {
    if (!plan || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice("");
    try {
      const { suggested, bankHolidaysChecked, bankHolidaysCheckedThrough, plan: view } = await requestPlan<{ suggested: number;
        bankHolidaysChecked: boolean; bankHolidaysCheckedThrough: string | null; plan: PlanView }>(`${path}/suggest-days`, {
        version: "work-plan-suggest-days.v1", quoteRevisionId: plan.quoteRevisionId, expectedVersion: plan.version, startDate,
      });
      reads.current++;
      show(view);
      setNotice(suggestedNotice(suggested, { checked: bankHolidaysChecked, through: bankHolidaysCheckedThrough }));
      if (suggested) window.dispatchEvent(new CustomEvent(PLAN_SAVED_EVENT, { detail: { jobId } }));
    } catch (error) {
      const stale = error instanceof PlanRequestError && error.message === "WORK_PLAN_VERSION_CONFLICT";
      const invalid = error instanceof PlanRequestError && error.message === "WORK_PLAN_INVALID_EDIT";
      setProblem(stale ? { message: "The plan changed since you opened it. No days were saved.", reload: true }
        : invalid ? { message: "Pick a start day from today up to three years ahead." }
        : { message: "The days could not be saved. Your plan is unchanged. Try again." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function taskEditor(task: EditableTask) {
    const existing = task.position !== undefined;
    const action = existing ? "Edit task" : "Plan task";
    return editing?.id === taskId(task) && !problem?.reload
      ? <TaskForm task={task} positions={(plan?.tasks.length ?? 0) + Number(!existing)} busy={busy}
          save={changes => void save(task, changes)} cancel={() => { setEditing(null); setProblem(null); }}/>
      : <button type="button" className="btn small" aria-label={`${action} ${task.title}`} disabled={busy || problem?.reload}
          onClick={() => { if (!plan) return; setEditing({ id: taskId(task), version: plan.version, revision: plan.variationRevisions?.[task.scopeItemId] }); setNotice(""); setProblem(null); }}>{action}</button>;
  }

  // One crew list per work plan screen (desktop Codex P1): a different job's plan, or the same job after a
  // reload, reads the signed-in firm's crew afresh, and nothing from an earlier screen or firm is kept.
  return <CrewProvider><Card title="Plan" id="work-plan">
    {problem && <div className="card-body" role="alert"><Note tone="warning">{problem.message}
      {problem.reload && <div className="form-actions"><button type="button" className="btn small" onClick={reload}>Reload plan</button></div>}
    </Note></div>}
    {notice && <p className="card-body" role="status">{notice}</p>}
    {outOfDate && <p className="card-body" role="status">The plan could not be refreshed and may be out of date. Reload the page to see the latest.</p>}
    {plan === undefined && !problem && <p className="card-body" role="status">Loading plan…</p>}
    {plan && <div className="card-body form">
      <div role="status"><Note><strong>{stages[plan.state]}</strong>{plan.acceptanceCancelled && " · Acceptance cancelled"}</Note></div>
      {plan.state === "accepted" && !plan.acceptanceCancelled &&
        <div className="form-actions"><button type="button" className="btn primary" disabled={busy || problem?.reload || editing !== null}
          onClick={() => void switchLive()}>Switch live</button></div>}
    </div>}
    {plan && plan.tasks.some(task => !task.scheduledDate) && editing === null && !problem?.reload &&
      <SuggestDays busy={busy} suggest={startDate => void suggestDays(startDate)}/>}
    {(plan === null || (plan && !plan.tasks.length && !plan.unplanned.length && !plan.extrasNotPlanned?.length)) &&
      <Empty title="No planned tasks yet" text={unmade ? "Make the plan from this quote's scope." : "Start with the scope from a quote revision."}/>}
    {unmade && plan === null && <div className="card-body form-actions">
      <button type="button" className="btn primary" disabled={busy} onClick={() => void makePlan()}>Make the plan</button>
    </div>}
    {plan?.tasks.map(task => {
      const changed = plan.changes.added.some(row => taskId(row) === taskId(task)) ||
        plan.changes.changed.some(row => taskId(row.after) === taskId(task));
      return <article className="card-body" key={taskId(task)}>
        <h3>{task.position}. {task.title}</h3>
        {plan.lines?.[task.scopeItemId] && <p data-testid="task-line">For: {plan.lines[task.scopeItemId]}</p>}
        <p>{task.trade} · {taskTime(task.durationMinutes)}{plan.templateKey === "trades.v1" ? " (Typical time, change to suit)" : ""} · {shortDate(task.scheduledDate ?? "") || "Day to set"}{task.assignee ? ` · ${task.assignee}` : task.assigneeRef ? <> · <CrewName crewId={task.assigneeRef}/></> : ""}</p>
        <div className="job-caption">
          <Tag tone={task.scheduledDate ? "green" : "amber"}>{task.scheduledDate ? "Scheduled" : "Planned"}</Tag>
          {changed && <Tag tone="amber">Changed since last quote revision</Tag>}
          {task.needsReview && <Tag tone="amber">Review previous edits</Tag>}
        </div>
        <PlanClashWarning clashes={clashesFor(clashView, task)} away={awayFor(clashView, task)} unchecked={uncheckedFor(clashView, task)}/>{/* E5A mount: warning only; DF-3 adds away */}
        {taskEditor(task)}
      </article>;
    })}
    {!!plan?.changes.removed.length && <div className="card-body">
      <h3>Removed since last quote revision</h3>
      <ul>{plan.changes.removed.map(task => <li key={taskId(task)}>{task.title}{task.needsReview && " · Review previous edits"}</li>)}</ul>
    </div>}
    {!!plan?.unplanned.length && <div className="card-body">
      <h3>Unplanned</h3>
      {plan.unplanned.map(item => <article key={item.scopeItemId}>
        <h4>{item.title}</h4>
        <p>Needs a trade, duration and place in the plan</p>
        {taskEditor(item)}
      </article>)}
    </div>}
    {!!plan?.extrasNotPlanned?.length && <div className="card-body">
      <h3>Not planned yet</h3>
      {plan.extrasNotPlanned.map(item => <article key={item.scopeItemId}>
        <h4>{item.title}</h4>
        <p>{notPlannedReason(item)}</p>
      </article>)}
    </div>}
  </Card></CrewProvider>;
}
