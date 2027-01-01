"use client";
import React, { useEffect, useRef, useState } from "react";
import type { PaymentScheduleView } from "@jobguard/api/workspace";
import { StageDraftCard } from "./v2-stage-draft";
import { UndoBar, useUndo } from "./undo";
import { V2InvoiceIssue } from "./v2-invoice-issue";

type StageDraft = { label: string; kind: "percentage" | "fixed"; value: string;
  trigger: "acceptance" | "date" | "task"; date: string; task: string };
const blank = (index: number): StageDraft => ({ label: ["Deposit", "Stage", "Completion"][index] ?? "Stage",
  kind: "percentage", value: ["30", "40", "30"][index] ?? "0", trigger: index ? "date" : "acceptance", date: "", task: "" });
const percent = (basisPoints: number) => {
  const whole = Math.trunc(basisPoints / 100), part = String(basisPoints % 100).padStart(2, "0").replace(/0+$/u, "");
  return part ? `${whole}.${part}` : String(whole);
};
/**
 * Q147 (DF-16): the stages a new schedule starts from. With the firm's default deposit, a deposit of that much on
 * acceptance and the rest on completion (a deposit of 100% is the only stage); with none, the usual three. The builder
 * still checks and saves them: nothing is saved until they press Save.
 */
export function startingStages(depositBasisPoints: number | null): StageDraft[] {
  if (depositBasisPoints === null) return [blank(0), blank(1), blank(2)];
  const deposit = { ...blank(0), value: percent(depositBasisPoints) };
  return depositBasisPoints === 10_000 ? [deposit] : [deposit, { ...blank(2), value: percent(10_000 - depositBasisPoints) }];
}
/**
 * Q147, Codex #1376 P2: what the defaults lookup means for a new schedule. Someone with no defaults to read (not the
 * owner, or signed out) starts from the usual stages; any other answer is a failed lookup the form says out loud,
 * never a silent 30% deposit.
 */
export function defaultsOutcome(status: number, body: unknown): { depositBasisPoints: number | null } | "failed" {
  if (status === 401 || status === 403 || status === 404) return { depositBasisPoints: null };
  if (status !== 200 || !body || typeof body !== "object" || !("defaults" in body)) return "failed";
  const { defaults } = body as { defaults: { depositBasisPoints?: number | null } | null };
  return { depositBasisPoints: defaults?.depositBasisPoints ?? null };
}
/** Q147 outside review (V6): the firm's default deposit is used only when it was read for the same session as the schedule. */
export function sameSession(schedule: unknown, defaults: unknown): boolean {
  return typeof schedule === "string" && schedule.length > 0 && schedule === defaults;
}
export const DEFAULTS_SWITCHED_MESSAGE = "You're signed in as another account in another tab, so your firm's default deposit wasn't used. Reload this page before you set the schedule.";
export const DEFAULTS_FAILED_MESSAGE = "JobGuard couldn't read your default deposit, so these are the usual stages (30% deposit). Check them before you save.";
/** CW-06: a stage date in plain words ("1 Feb 2027"). "Date not set" only when there is no date. */
export function stageDate(date: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/u.test(date) ? new Date(`${date}T12:00:00Z`) : null;
  return day && !Number.isNaN(day.getTime())
    ? day.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "Date not set";
}
/** CW-06: a stage date more than three years ahead is refused before saving (a typed 2099 was test data, not a plan). */
export function stageDateTooFar(date: string, today: Date = new Date()): boolean {
  const limit = new Date(today); limit.setUTCFullYear(limit.getUTCFullYear() + 3);
  return /^\d{4}-\d{2}-\d{2}$/u.test(date) && date > limit.toISOString().slice(0, 10);
}
export const STAGE_DATE_TOO_FAR = "Pick a stage date within the next three years. Nothing was saved.";
/** A date stage's amount is fixed when the stage becomes due (the first read on or after the date), not when it is invoiced. */
export function DateStageLine({ label, amount, date }: { label: string; amount: string; date: string }) {
  return <span>{label} — £{amount} ex-VAT · due from {stageDate(date)}; amount fixed once it is due</span>;
}

/**
 * Desktop Codex P1 at f38d5de8: the stages being typed belong to the accepted quote the form opened on. When a poll
 * shows another accepted quote (one cancelled, another accepted), the form is cleared so the old stages are never
 * saved against the new quote's revision without the builder seeing the new total first.
 */
export function formForRevision(shownRevision: string | null, loadedRevision: string, stages: StageDraft[],
  start: StageDraft[] = startingStages(null)) {
  const changed = shownRevision !== null && shownRevision !== loadedRevision;
  return { changed, stages: changed ? start : stages };
}
/** PS-05: a schedule an older draft left half-frozen can't freeze anything more; reloading won't change that. */
export const RECONCILE_MESSAGE = "This payment schedule needs reconciling before any more stages can fall due. Reloading won't fix it: contact support.";
/** Before the customer says yes there is nothing to schedule: the next step, shown as a plain note and never as an alert. */
export const ACCEPT_FIRST_MESSAGE = "You can set a payment schedule once your customer accepts the quote.";
const failure = (code: unknown, fallback: string) => code === "SCHEDULE_RECONCILE_CONFLICT" ? RECONCILE_MESSAGE : fallback;
export const QUOTE_CHANGED_MESSAGE = "The accepted quote changed, so the form was cleared. Check the new total and enter the stages again.";

type ShownTask = { scopeItemId: string; taskKey: string; variationRevisionId?: string;
  extra?: { description: string; quantity: string; unit: string } | null };
const taskId = (task: { scopeItemId: string; taskKey: string }) => `${task.scopeItemId}/${task.taskKey}`;
/**
 * PS-04 (desktop Codex P1 at 896b4799): the revision of an approved extra that a confirmation names is the one the
 * builder was first shown, never one a background poll brought in. A poll that finds an extra approved again marks
 * its task changed; the builder must look at the new work before the button confirms it.
 */
export function reconcileShownRevisions(seen: Readonly<Record<string, string>>, tasks: readonly ShownTask[]) {
  const next = { ...seen };
  const changed: string[] = [];
  for (const task of tasks) {
    if (!task.variationRevisionId) continue;
    const key = taskId(task);
    if (next[key] === undefined) next[key] = task.variationRevisionId;
    else if (next[key] !== task.variationRevisionId) changed.push(key);
  }
  return { seen: next, changed };
}
/** The work a task confirmation is for, and the check the builder must make when the extra changed since. */
export function TaskConfirmation({ task, changed, busy, onConfirm, onChecked }: { task: ShownTask | undefined;
  changed: boolean; busy: boolean; onConfirm: () => void; onChecked: () => void }) {
  const extra = task?.extra;
  return <>
    {extra && <p>Extra: {extra.description} · {extra.quantity} {extra.unit}</p>}
    {changed && <p role="alert">This extra was approved again since you opened the schedule. Check the work above before confirming.</p>}
    {changed && <button type="button" disabled={busy} onClick={onChecked}>I&apos;ve checked the new work</button>}
    <button type="button" disabled={busy || changed} onClick={onConfirm}>Confirm task done for this schedule</button>
  </>;
}

/** The payment plan's line in the pilot: real drafts the builder can issue; nothing goes to the customer from here. */
export const PILOT_PAYMENT_PLAN = "Your plan for billing this job. When a stage is due it gets a draft to check, and you can issue it as an invoice. Amounts here don't include VAT. An invoice adds VAT only if you're VAT-registered.";
export function V2PaymentSchedule({ jobId, pilot = false }: { jobId: string; pilot?: boolean }) {
  const [view, setView] = useState<PaymentScheduleView | null>(null);
  const [stages, setStages] = useState(() => [blank(0), blank(1), blank(2)]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ fingerprint: string; commandId: string } | null>(null);
  const formRevision = useRef<string | null>(null);
  // Q147: the firm's default deposit, once, for the owner only (anyone else gets no defaults and the usual stages).
  // Save waits for the answer (at most 5 seconds), and a failed lookup is said, not hidden (Codex #1376 P2).
  const start = useRef(startingStages(null)), touched = useRef(false);
  const [defaults, setDefaults] = useState<"loading" | "ready" | "failed" | "switched">("loading");
  // Outside review (V6): the defaults answer and the schedule read each name their session. The deposit is used only
  // once both are in and name the same one; a mismatch (another account signed in elsewhere) is said and blocks Save.
  const bound = useRef<{ schedule?: string | null; defaults?: { session: unknown; depositBasisPoints: number | null } }>({});
  // Outside review (X3): this runs on every schedule read, not only the first, and a defaults answer that names
  // another session blocks Save even with no deposit. Once switched it stays switched until the page is reloaded, and
  // the stages go back to the usual ones even if the builder changed them, so no other account's deposit stays on show.
  const switched = useRef(false);
  const settle = () => {
    const { schedule, defaults: read } = bound.current;
    if (schedule === undefined || read === undefined) return;
    const named = typeof read.session === "string" && read.session.length > 0;
    if (switched.current || (named && !sameSession(schedule, read.session))
      || (read.depositBasisPoints !== null && !sameSession(schedule, read.session))) {
      switched.current = true;
      start.current = startingStages(null);
      setStages(start.current);
      setDefaults("switched"); return;
    }
    if (read.depositBasisPoints !== null) {
      start.current = startingStages(read.depositBasisPoints);
      if (!touched.current) setStages(start.current);
    }
    setDefaults("ready");
  };
  const shownRevisions = useRef<Record<string, string>>({});
  const [changedTasks, setChangedTasks] = useState<string[]>([]);
  // Pilot: drafts the stage panel below reports as issued (from the job's saved stage invoices).
  const [issuedDrafts, setIssuedDrafts] = useState<Record<string, boolean | null>>({});
  const showTasks = (data: PaymentScheduleView) => {
    const shown = reconcileShownRevisions(shownRevisions.current, data.tasks);
    shownRevisions.current = shown.seen;
    setChangedTasks(shown.changed);
  };
  const path = `/api/jobs/${jobId}/payment-schedule`;
  useEffect(() => {
    let active = true;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 5_000);
    void fetch("/api/v2-backend/firm/defaults", { cache: "no-store", signal: abort.signal }).then(async response => {
      const body = await response.json().catch(() => null);
      const outcome = defaultsOutcome(response.status, body);
      if (!active) return;
      if (outcome === "failed") { setDefaults("failed"); return; }
      bound.current.defaults = { session: (body as { session?: unknown } | null)?.session, depositBasisPoints: outcome.depositBasisPoints };
      settle();
    }).catch(() => { if (active) setDefaults("failed"); }).finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); abort.abort(); };
  }, []);
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(path, { cache: "no-store" });
        const data = await response.json();
        if (!active) return;
        if (data.code === "SCHEDULE_ACCEPTANCE_REQUIRED") { setError(ACCEPT_FIRST_MESSAGE); return; }
        if (!response.ok) { setError(failure(data.code, "Payment schedule unavailable. Try again.")); return; }
        // Outside review (X3): the session is checked before the form is rebuilt, so a cleared form starts from the
        // stages this read allows, never from a deposit read for the account signed in before.
        bound.current.schedule = typeof data.session === "string" ? data.session : null;
        settle();
        const form = formForRevision(formRevision.current, data.quoteRevisionId, [], start.current);
        formRevision.current = data.quoteRevisionId;
        if (form.changed) { setStages(form.stages); pending.current = null; }
        if (form.changed) shownRevisions.current = {};
        showTasks(data); setView(data); setError(form.changed ? QUOTE_CHANGED_MESSAGE : "");
      } catch { if (active) setError("Payment schedule unavailable. Try again."); }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => { active = false; clearInterval(timer); };
  }, [path]);
  const change = (index: number, patch: Partial<StageDraft>) => {
    touched.current = true;
    setStages(current => current.map((stage, i) => i === index ? { ...stage, ...patch } : stage));
  };
  const undo = useUndo();
  /** CW-35: removing the last stage offers Undo, which puts the same stage back where it was. */
  const removeLastStage = () => {
    const index = stages.length - 1, stage = stages[index];
    if (index < 1 || !stage) return;
    touched.current = true;
    setStages(current => current.slice(0, -1));
    undo.offer({ message: `Stage ${index + 1} removed.`, restore: () => setStages(current => [...current.slice(0, index), stage, ...current.slice(index)]) });
  };
  const save = async () => {
    if (!view) return;
    undo.close();
    if (stages.some(stage => stage.trigger === "date" && stageDateTooFar(stage.date))) { setError(STAGE_DATE_TOO_FAR); return; }
    const fingerprint = JSON.stringify(stages);
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, commandId: crypto.randomUUID() };
    const commandId = pending.current.commandId;
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        version: "payment-schedule-set.v1", commandId, jobId,
        quoteRevisionId: formRevision.current ?? view.quoteRevisionId, expectedVersion: 0,
        stages: stages.map(stage => ({ label: stage.label, split: { kind: stage.kind, value: stage.value },
          trigger: stage.trigger === "acceptance" ? { kind: "acceptance" } : stage.trigger === "date" ?
            { kind: "date", date: stage.date } : { kind: "task", scopeItemId: stage.task.split("/")[0], taskKey: stage.task.split("/")[1] } })),
      }) });
      if (!response.ok) { setError("Could not save. Check the split and triggers, then reload if another person saved it."); return; }
      const reload = await fetch(path, { cache: "no-store" });
      if (!reload.ok) throw new Error("reload");
      const fresh = await reload.json();
      showTasks(fresh); setView(fresh);
    } catch { setError("Could not load the saved schedule. Reload to check before trying again."); }
    finally { setBusy(false); }
  };
  const confirmTask = async (scopeItemId: string, taskKey: string) => {
    if (!view?.schedule) return;
    // PS-04: an approved extra's task names the approved revision the builder was shown (and checked again after any
    // change), so a later approval, even one a poll has already brought in, is refused.
    const variationRevisionId = shownRevisions.current[`${scopeItemId}/${taskKey}`];
    if (changedTasks.includes(`${scopeItemId}/${taskKey}`)) return;
    const fingerprint = `${scopeItemId}/${taskKey}/${view.schedule.version}/${variationRevisionId ?? ""}`;
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        version: "payment-schedule-task-done.v1", commandId: pending.current.commandId, jobId,
        quoteRevisionId: view.quoteRevisionId, expectedVersion: view.schedule.version, scopeItemId, taskKey,
        ...(variationRevisionId && { variationRevisionId }),
      }) });
      if (!response.ok) { setError(failure((await response.json().catch(() => ({}))).code, "Could not confirm the task. Reload the schedule and check its current state.")); return; }
      const reload = await fetch(path, { cache: "no-store" });
      if (!reload.ok) throw new Error("reload");
      const fresh = await reload.json();
      showTasks(fresh); setView(fresh);
    } catch { setError("Could not load the saved task confirmation. Reload to check before trying again."); }
    finally { setBusy(false); }
  };
  // K5B-1: make or withdraw a stage's draft. A retry of the same press reuses its command id.
  const draftCommand = async (body: Record<string, unknown>, fingerprint: string) => {
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, commandId: pending.current.commandId }) });
      if (!response.ok) { setError(failure((await response.json().catch(() => ({}))).code, "Could not save the draft. Reload the schedule and check the stage.")); return; }
      const reload = await fetch(path, { cache: "no-store" });
      if (!reload.ok) throw new Error("reload");
      const fresh = await reload.json();
      showTasks(fresh); setView(fresh);
    } catch { setError("Could not load the saved draft. Reload to check before trying again."); }
    finally { setBusy(false); }
  };
  return <section aria-labelledby="payment-schedule-heading" className="card">
    <h2 id="payment-schedule-heading">Payment schedule</h2>
    {/* G1 walk fault 1b: in the pilot these are the builder's own jobs, and a due draft can be issued as an invoice here. */}
    {pilot ? <p>{PILOT_PAYMENT_PLAN}</p> : <><p>Practice sandbox — synthetic data; nothing is sent or charged.</p>
    <p>Plan only. No invoice is issued or sent. A due stage can have a draft to check. Every amount here is ex-VAT; VAT is added only on an invoice.</p></>}
    {error && <p role={error === ACCEPT_FIRST_MESSAGE ? "status" : "alert"}>{error}</p>}
    {!view && !error && <p>Loading payment schedule…</p>}
    {view && <p>Accepted quote total: £{view.acceptedTotal} ex-VAT</p>}
    {view?.schedule ? <>
      <ol>{view.schedule.stages.map((stage, index) => <li key={index}>
        {stage.trigger.kind === "date"
          ? <DateStageLine label={stage.label} amount={stage.amount} date={stage.trigger.date}/>
          : <strong>{stage.label} — £{stage.amount} ex-VAT</strong>}
        <p>{stage.frozen ? "Due now · amount fixed" : stage.status === "due" ? "Due now" : "Planned"} · {
          stage.trigger.kind === "acceptance" ? "On acceptance" : stage.trigger.kind === "date" ? stageDate(stage.trigger.date) : `On task done: ${stage.trigger.taskKey}`}</p>
        {stage.triggerRemoved && <p role="status">Trigger task removed from the plan. This stage stays in the total.</p>}
        {stage.status === "planned" && stage.trigger.kind === "task" && !stage.triggerRemoved && (() => {
          const { scopeItemId, taskKey } = stage.trigger;
          const key = `${scopeItemId}/${taskKey}`;
          return <TaskConfirmation task={view.tasks.find(task => taskId(task) === key)} changed={changedTasks.includes(key)} busy={busy}
            onConfirm={() => void confirmTask(scopeItemId, taskKey)}
            onChecked={() => {
              const current = view.tasks.find(task => taskId(task) === key)?.variationRevisionId;
              if (current) shownRevisions.current = { ...shownRevisions.current, [key]: current };
              setChangedTasks(list => list.filter(item => item !== key));
            }}/>;
        })()}
        {stage.drafts.map(draft => <StageDraftCard key={draft.draftNo} stageLabel={stage.label} draft={draft} busy={busy}
          issued={issuedDrafts[`${view.quoteRevisionId}/${index}/${draft.draftNo}`] === true}
          checking={!(`${view.quoteRevisionId}/${index}/${draft.draftNo}` in issuedDrafts)}
          unchecked={issuedDrafts[`${view.quoteRevisionId}/${index}/${draft.draftNo}`] === null}
          onWithdraw={() => void draftCommand({ version: "v2-stage-draft-withdraw-command.v1", quoteRevisionId: view.quoteRevisionId, stageIndex: index, draftNo: draft.draftNo,
            reason: "Withdrawn by the builder" }, `withdraw/${view.quoteRevisionId}/${index}/${draft.draftNo}`)}/>)}
        {/* PILOT-STAGE-ISSUE: in the pilot each live draft can be issued as an invoice here; elsewhere this shows nothing. */}
        {stage.drafts.filter(draft => !draft.withdrawnAt).map(draft => <V2InvoiceIssue key={`issue-${draft.draftNo}`} jobId={jobId}
          stage={{ quoteRevisionId: view.quoteRevisionId, stageIndex: index, draftNo: draft.draftNo, label: stage.label,
            deposit: index === 0 && stage.trigger.kind === "acceptance" }}
          onStageIssued={issued => setIssuedDrafts(current => {
            const key = `${view.quoteRevisionId}/${index}/${draft.draftNo}`;
            // Once issued, always issued (an invoice can't be un-issued): a later read that says otherwise is stale.
            return current[key] === issued || current[key] === true ? current : { ...current, [key]: issued };
          })}/>)}
        {stage.status === "due" && stage.drafts.every(draft => draft.withdrawnAt) && <button type="button" disabled={busy}
          onClick={() => void draftCommand({ version: "v2-stage-draft-command.v1", quoteRevisionId: view.quoteRevisionId, stageIndex: index },
            `draft/${view.quoteRevisionId}/${index}/${stage.drafts.length + 1}`)}>Make draft invoice</button>}
      </li>)}</ol>
      <p>Extras approved before the schedule was set: £{view.schedule.extrasBeforeSchedule} ex-VAT — for a later invoice or the final account.</p>
      <p>Extras since the schedule was set: £{view.schedule.extrasSinceSchedule} ex-VAT</p>
      <p>Extras outside the stages: £{view.schedule.unscheduledExtras} ex-VAT — for a later invoice or the final account.</p>
      {view.schedule.unscheduledExtras !== "0.00" && view.schedule.stages.every(stage => stage.status === "due") &&
        <p>£{view.schedule.unscheduledExtras} approved after the last stage was due. It goes on the final account (ex-VAT).</p>}
      <p>Stages already due stay fixed at the amount shown when they became due. Extras are shared across planned stages in proportion to their amounts; the last takes the remainder.</p>
    </> : view && <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <p>Set this schedule once for the accepted quote. Fixed amounts come first. Percentages share what is left and must total 100%. With no percentages, the fixed amounts must add up to the quote.</p>
      {stages.map((stage, index) => <fieldset key={index} style={{ minWidth: 0, marginBottom: 16 }}>
        <legend>Stage {index + 1}</legend>
        <label>Label <input required maxLength={100} value={stage.label} onChange={event => change(index, { label: event.target.value })}/></label>
        <label>Split <select value={stage.kind} onChange={event => change(index, { kind: event.target.value as StageDraft["kind"] })}>
          <option value="percentage">Percentage</option><option value="fixed">Fixed amount (£, ex-VAT)</option>
        </select></label>
        <label>Value <input required inputMode="decimal" value={stage.value} onChange={event => change(index, { value: event.target.value })}/></label>
        <label>Due when <select value={stage.trigger} onChange={event => change(index, { trigger: event.target.value as StageDraft["trigger"] })}>
          <option value="acceptance">Quote accepted</option><option value="date">On a date</option><option value="task">Plan task done</option>
        </select></label>
        {stage.trigger === "date" && <label>Date <input required type="date" value={stage.date} onChange={event => change(index, { date: event.target.value })}/></label>}
        {stage.trigger === "task" && <label>Plan task <select required value={stage.task} onChange={event => change(index, { task: event.target.value })}>
          <option value="">Choose a task</option>{view.tasks.map(task => <option key={`${task.scopeItemId}/${task.taskKey}`} value={`${task.scopeItemId}/${task.taskKey}`}>{task.taskKey}</option>)}
        </select></label>}
      </fieldset>)}
      <button type="button" disabled={stages.length >= 20 || busy} onClick={() => { touched.current = true; setStages(current => [...current, blank(current.length)]); }}>Add stage</button>{" "}
      <button type="button" disabled={stages.length <= 1 || busy} onClick={removeLastStage}>Remove last stage</button>{" "}
      {defaults === "failed" && <p role="status">{DEFAULTS_FAILED_MESSAGE}</p>}
      {defaults === "switched" && <p role="alert">{DEFAULTS_SWITCHED_MESSAGE}</p>}
      <button type="submit" disabled={busy || defaults === "loading" || defaults === "switched"}>{busy ? "Saving…" : defaults === "loading" ? "Loading your defaults…" : "Set payment schedule"}</button>
      <UndoBar undo={undo}/>
    </form>}
  </section>;
}
