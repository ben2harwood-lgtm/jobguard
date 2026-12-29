"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Note, Tag } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { PLAN_SAVED_EVENT } from "./work-plan";

// V2-F1: the routes' JSON, as this card reads it. Client code keeps server packages out.
type ClosedReason = "locked" | "invoiced" | null;
type Kind = "done" | "blocked" | "changed";
type Progress = { commandId: string; scopeItemId: string; taskKey: string; version: number; kind: Kind; note: string };
type PlanTask = { scopeItemId: string; key: string; title: string; scheduledDate?: string | null };
type Plan = { quoteRevisionId: string; tasks: PlanTask[] };

const text = (value: unknown): value is string => typeof value === "string";
const kinds = new Set<unknown>(["done", "blocked", "changed"]);

/** Only a versioned progress reply for the job asked about is shown. */
export function isProgressView(value: unknown, jobId: string): value is { progress: Progress[]; closedReason?: ClosedReason } {
  const view = value as { version?: unknown; jobId?: unknown; progress?: unknown; closedReason?: unknown } | null;
  return view?.version === "v2-task-progress-view.v1" && view.jobId === jobId && Array.isArray(view.progress)
    && (view.closedReason == null || view.closedReason === "locked" || view.closedReason === "invoiced")
    && (view.progress as Progress[]).every(row => row && text(row.commandId) && text(row.scopeItemId) && text(row.taskKey)
      && Number.isInteger(row.version) && kinds.has(row.kind) && text(row.note));
}

function isPlan(value: unknown): value is Plan {
  const plan = value as Plan & { planMade?: unknown } | null;
  return plan?.planMade !== false && text(plan?.quoteRevisionId) && Array.isArray(plan.tasks)
    && plan.tasks.every(task => task && text(task.scopeItemId) && text(task.key) && text(task.title));
}

/** The latest row per task, and how many rows the task has (its next expected version). */
export function latestByTask(progress: readonly Progress[]) {
  const latest = new Map<string, Progress>();
  for (const row of progress) {
    const id = `${row.scopeItemId}/${row.taskKey}`;
    if ((latest.get(id)?.version ?? 0) < row.version) latest.set(id, row);
  }
  return latest;
}

type Base = { quoteRevisionId: string; expectedVersion: number };
type Intent = { scopeItemId: string; taskKey: string; kind: Kind; note: string };
export type ProgressCommand = Base & Intent & { version: "v2-task-progress-command.v1"; commandId: string };

/**
 * H1 TP-03: the command for a press. A retry of the same press (same task, kind and note) resends the pending command
 * unchanged, with its command id, revision and expected version, so a lost reply replays instead of recording twice,
 * even though the list has been read again since.
 */
export function progressCommand(pending: ProgressCommand | null, base: Base, intent: Intent): ProgressCommand {
  const wanted = { ...intent, note: intent.note.trim() };
  if (pending && pending.scopeItemId === wanted.scopeItemId && pending.taskKey === wanted.taskKey
    && pending.kind === wanted.kind && pending.note === wanted.note) return pending;
  // Only the server's fields: the form's open state, passed as the base, also carries UI fields, and the schema is strict.
  return { version: "v2-task-progress-command.v1", commandId: crypto.randomUUID(), quoteRevisionId: base.quoteRevisionId,
    expectedVersion: base.expectedVersion, scopeItemId: wanted.scopeItemId, taskKey: wanted.taskKey, kind: wanted.kind, note: wanted.note };
}

/** A pending command stays until a read shows the row it saved. */
export function reconcile(pending: ProgressCommand | null, progress: readonly Progress[]) {
  return pending && progress.some(row => row.commandId === pending.commandId) ? null : pending;
}

const BADGE: Record<Kind, readonly [string, string]> = { done: ["green", "Done"], blocked: ["amber", "Blocked"], changed: ["blue", "Changed"] };
const MESSAGES: Record<string, string> = {
  TASK_PROGRESS_VERSION_CONFLICT: "Someone recorded progress on this task since you opened it. Nothing was saved; the list has been read again.",
  TASK_PROGRESS_PLAN_CHANGED: "The plan changed since you opened it. Nothing was saved; the list has been read again.",
  TASK_PROGRESS_JOB_CLOSED: "This job's site work is closed, so no new progress can be recorded.",
  TASK_PROGRESS_JOB_NOT_LIVE: "Switch this job live to record progress on site. Nothing was saved.",
};

/** Records what happened on site. It never marks proof, completion or payment: it only feeds tomorrow's check. */
export function TaskProgress({ jobId }: { jobId: string }) {
  const jobPath = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}`;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [progress, setProgress] = useState<Progress[]>([]);
  const [closedReason, setClosedReason] = useState<ClosedReason>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The form keeps the revision and version it was opened on: a refresh while it is open never changes what it sends.
  const [open, setOpen] = useState<{ id: string; kind: Kind } & Base | null>(null);
  const [busy, setBusy] = useState(false);
  const reads = useRef(0);
  // A retried save resends its command, so a lost reply can't record twice.
  const pending = useRef<ProgressCommand | null>(null);

  const refresh = useCallback(() => {
    const read = ++reads.current;
    void Promise.all([fetch(`${jobPath}/work-plan`, { cache: "no-store" }), fetch(`${jobPath}/task-progress`, { cache: "no-store" })])
      .then(async ([planResponse, progressResponse]) => {
        const planBody: unknown = planResponse.ok ? await planResponse.json() : null;
        const progressBody: unknown = progressResponse.ok ? await progressResponse.json() : null;
        if (read !== reads.current) return;
        if (!isProgressView(progressBody, jobId)) { setProblem("Progress could not open. Nothing was changed. Reload the page to try again."); return; }
        setPlan(isPlan(planBody) ? planBody : null);
        setProgress(progressBody.progress);
        setClosedReason(progressBody.closedReason ?? null);
        // A save whose reply was lost shows up here: it landed, so the next press is a new command.
        if (pending.current && !reconcile(pending.current, progressBody.progress)) {
          pending.current = null;
          setOpen(null);
          setProblem(null);
        }
      }).catch(() => { if (read === reads.current) setProblem("Progress could not open. Nothing was changed. Reload the page to try again."); });
  }, [jobId, jobPath]);

  useEffect(() => { refresh(); return () => { reads.current++; }; }, [refresh]);
  useEffect(() => {
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
      if (id === jobId) refresh();
    };
    const names = [PLAN_SAVED_EVENT, JOB_SAVED_EVENT];
    names.forEach(name => window.addEventListener(name, changed));
    return () => names.forEach(name => window.removeEventListener(name, changed));
  }, [jobId, refresh]);

  async function record(task: PlanTask, kind: Kind, note: string, base: Base) {
    if (!plan || busy) return;
    setBusy(true);
    const command = progressCommand(pending.current, base, { scopeItemId: task.scopeItemId, taskKey: task.key, kind, note });
    pending.current = command;
    try {
      const response = await fetch(`${jobPath}/task-progress`, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) });
      const body = await response.json().catch(() => null) as { code?: string } | null;
      if (response.ok) {
        pending.current = null;
        setProblem(null);
        setOpen(null);
        // Tomorrow's check reads progress: tell it, and the rest of the page, that the job changed.
        window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId } }));
      } else {
        // Refused: nothing was saved. The form closes, so the next press opens on the list as read again.
        if (response.status === 409) { pending.current = null; setOpen(null); }
        if (body?.code === "POST_LOCK_WORK_REQUIRES_LINKED_JOB") {
          setClosedReason("locked");
          return;
        }
        setProblem(MESSAGES[body?.code ?? ""] ?? "Progress could not be saved. Nothing was recorded. Try again.");
      }
    } catch {
      setProblem("Progress could not be saved. Try again: a retry won't record it twice.");
    } finally {
      setBusy(false);
      refresh();
    }
  }

  if (!plan && !problem) return null;
  const latest = latestByTask(progress);
  return <Card title="Progress on site" sub="What happened to each planned task" id="task-progress">
    <div className="card-body" data-testid="task-progress">
      {closedReason ? <p role="status">
        {closedReason === "invoiced" ? "This job has been invoiced." : "The final account is locked."}
        {" "}Progress is closed. Start a linked job for new site work.
      </p> : <>
        {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
        <p>Recording progress never marks proof, completion or payment. Tomorrow&apos;s check counts a task marked Done as finished.</p>
      </>}
      {plan && <ul className="list">
        {plan.tasks.map(task => {
          const id = `${task.scopeItemId}/${task.key}`;
          const row = latest.get(id);
          const next = row?.version ?? 0;
          return <li key={id} data-testid="task-progress-row">
            <div><strong>{task.title}</strong> {row && <span data-testid="task-progress-status"><Tag tone={BADGE[row.kind][0]}>{BADGE[row.kind][1]}</Tag></span>}</div>
            {row?.note && <p>{row.note}</p>}
            {!closedReason && (open?.id === id
              ? <form onSubmit={event => { event.preventDefault(); void record(task, open.kind, String(new FormData(event.currentTarget).get("note") ?? ""), open); }}>
                <label>{open.kind === "blocked" ? "What is blocking it?" : "What changed?"}
                  <textarea name="note" required maxLength={2000} rows={2}/></label>
                <div className="form-actions">
                  <button type="button" className="btn small" onClick={() => setOpen(null)} disabled={busy}>Cancel</button>
                  <button className="btn small primary" disabled={busy}>Save</button>
                </div>
              </form>
              : <div className="form-actions">
                <button type="button" className="btn small" disabled={busy} onClick={() => void record(task, "done", "", { quoteRevisionId: plan.quoteRevisionId, expectedVersion: next })}
                  aria-label={`Mark ${task.title} done`}>Done</button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setOpen({ id, kind: "blocked", quoteRevisionId: plan.quoteRevisionId, expectedVersion: next })}
                  aria-label={`Mark ${task.title} blocked`}>Blocked</button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setOpen({ id, kind: "changed", quoteRevisionId: plan.quoteRevisionId, expectedVersion: next })}
                  aria-label={`Mark ${task.title} changed`}>Changed</button>
              </div>)}
          </li>;
        })}
      </ul>}
    </div>
  </Card>;
}
