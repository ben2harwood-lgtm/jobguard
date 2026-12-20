"use client";
import React, { useEffect, useRef, useState } from "react";
import type { PaymentScheduleView } from "@jobguard/api/workspace";
import { StageDraftCard } from "./v2-stage-draft";
import { UndoBar, useUndo } from "./undo";

type StageDraft = { label: string; kind: "percentage" | "fixed"; value: string;
  trigger: "acceptance" | "date" | "task"; date: string; task: string };
const blank = (index: number): StageDraft => ({ label: ["Deposit", "Stage", "Completion"][index] ?? "Stage",
  kind: "percentage", value: ["30", "40", "30"][index] ?? "0", trigger: index ? "date" : "acceptance", date: "", task: "" });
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
export function formForRevision(shownRevision: string | null, loadedRevision: string, stages: StageDraft[]) {
  const changed = shownRevision !== null && shownRevision !== loadedRevision;
  return { changed, stages: changed ? [blank(0), blank(1), blank(2)] : stages };
}
export const QUOTE_CHANGED_MESSAGE = "The accepted quote changed, so the form was cleared. Check the new total and enter the stages again.";

export function V2PaymentSchedule({ jobId }: { jobId: string }) {
  const [view, setView] = useState<PaymentScheduleView | null>(null);
  const [stages, setStages] = useState(() => [blank(0), blank(1), blank(2)]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ fingerprint: string; commandId: string } | null>(null);
  const formRevision = useRef<string | null>(null);
  const path = `/api/jobs/${jobId}/payment-schedule`;
  const undo = useUndo();
  const closeUndo = undo.close;
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(path, { cache: "no-store" });
        const data = await response.json();
        if (!active) return;
        if (!response.ok) { setError(data.code === "SCHEDULE_ACCEPTANCE_REQUIRED" ? "Accept the quote before setting a payment schedule." : "Payment schedule unavailable. Try again."); return; }
        const form = formForRevision(formRevision.current, data.quoteRevisionId, []);
        formRevision.current = data.quoteRevisionId;
        // A different accepted quote clears the form and ends any Undo, so no old stage comes back into the new form.
        if (form.changed) { closeUndo(); setStages(form.stages); pending.current = null; }
        setView(data); setError(form.changed ? QUOTE_CHANGED_MESSAGE : "");
      } catch { if (active) setError("Payment schedule unavailable. Try again."); }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => { active = false; clearInterval(timer); };
  }, [path, closeUndo]);
  const change = (index: number, patch: Partial<StageDraft>) => setStages(current => current.map((stage, i) => i === index ? { ...stage, ...patch } : stage));
  /** CW-35: removing the last stage offers Undo, which puts the same stage back where it was, but only into the form for
   * the same accepted quote. */
  const removeLastStage = () => {
    const index = stages.length - 1, stage = stages[index], revision = formRevision.current;
    if (index < 1 || !stage) return;
    setStages(current => current.slice(0, -1));
    undo.offer({ message: `Stage ${index + 1} removed.`, restore: () => {
      if (formRevision.current !== revision) return;
      setStages(current => [...current.slice(0, index), stage, ...current.slice(index)]);
    } });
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
      setView(await reload.json());
    } catch { setError("Could not load the saved schedule. Reload to check before trying again."); }
    finally { setBusy(false); }
  };
  const confirmTask = async (scopeItemId: string, taskKey: string) => {
    if (!view?.schedule) return;
    const fingerprint = `${scopeItemId}/${taskKey}/${view.schedule.version}`;
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        version: "payment-schedule-task-done.v1", commandId: pending.current.commandId, jobId,
        quoteRevisionId: view.quoteRevisionId, expectedVersion: view.schedule.version, scopeItemId, taskKey,
      }) });
      if (!response.ok) { setError("Could not confirm the task. Reload the schedule and check its current state."); return; }
      const reload = await fetch(path, { cache: "no-store" });
      if (!reload.ok) throw new Error("reload");
      setView(await reload.json());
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
      if (!response.ok) { setError("Could not save the draft. Reload the schedule and check the stage."); return; }
      const reload = await fetch(path, { cache: "no-store" });
      if (!reload.ok) throw new Error("reload");
      setView(await reload.json());
    } catch { setError("Could not load the saved draft. Reload to check before trying again."); }
    finally { setBusy(false); }
  };
  return <section aria-labelledby="payment-schedule-heading" className="card">
    <h2 id="payment-schedule-heading">Payment schedule</h2>
    <p>Practice sandbox — synthetic data; nothing is sent or charged.</p>
    <p>Plan only. No invoice is issued or sent. A due stage can have a draft to check. Every amount here is ex-VAT; VAT is added only on an invoice.</p>
    {error && <p role="alert">{error}</p>}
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
        {stage.status === "planned" && stage.trigger.kind === "task" && !stage.triggerRemoved && <button type="button" disabled={busy}
          onClick={() => { if (stage.trigger.kind === "task") void confirmTask(stage.trigger.scopeItemId, stage.trigger.taskKey); }}>
          Confirm task done for this schedule
        </button>}
        {stage.drafts.map(draft => <StageDraftCard key={draft.draftNo} stageLabel={stage.label} draft={draft} busy={busy}
          onWithdraw={() => void draftCommand({ version: "v2-stage-draft-withdraw-command.v1", quoteRevisionId: view.quoteRevisionId, stageIndex: index, draftNo: draft.draftNo,
            reason: "Withdrawn by the builder" }, `withdraw/${view.quoteRevisionId}/${index}/${draft.draftNo}`)}/>)}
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
      <button type="button" disabled={stages.length >= 20 || busy} onClick={() => setStages(current => [...current, blank(current.length)])}>Add stage</button>{" "}
      <button type="button" disabled={stages.length <= 1 || busy} onClick={removeLastStage}>Remove last stage</button>{" "}
      <button type="submit" disabled={busy}>{busy ? "Saving…" : "Set payment schedule"}</button>
      <UndoBar undo={undo}/>
    </form>}
  </section>;
}
