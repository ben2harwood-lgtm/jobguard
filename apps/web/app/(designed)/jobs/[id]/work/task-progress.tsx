"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Note, Tag } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { PLAN_SAVED_EVENT } from "./work-plan";

// V2-F1: the routes' JSON, as this card reads it. Client code keeps server packages out.
type Kind = "done" | "blocked" | "changed";
type Progress = { commandId: string; scopeItemId: string; taskKey: string; version: number; kind: Kind; note: string };
type PlanTask = { scopeItemId: string; key: string; title: string; scheduledDate?: string | null };
type Plan = { quoteRevisionId: string; tasks: PlanTask[] };

const text = (value: unknown): value is string => typeof value === "string";
const kinds = new Set<unknown>(["done", "blocked", "changed"]);

/** Only a versioned progress reply for the job asked about is shown. */
export function isProgressView(value: unknown, jobId: string): value is { progress: Progress[] } {
  const view = value as { version?: unknown; jobId?: unknown; progress?: unknown } | null;
  return view?.version === "v2-task-progress-view.v1" && view.jobId === jobId && Array.isArray(view.progress)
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
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; kind: Kind } | null>(null);
  const [busy, setBusy] = useState(false);
  const reads = useRef(0);
  // A retried save reuses its command id, so a lost reply can't record twice.
  const pending = useRef<{ payload: string; commandId: string } | null>(null);

  const refresh = useCallback(() => {
    const read = ++reads.current;
    void Promise.all([fetch(`${jobPath}/work-plan`, { cache: "no-store" }), fetch(`${jobPath}/task-progress`, { cache: "no-store" })])
      .then(async ([planResponse, progressResponse]) => {
        const planBody: unknown = planResponse.ok ? await planResponse.json() : null;
        const progressBody: unknown = progressResponse.ok ? await progressResponse.json() : null;
        if (read !== reads.current) return;
        if (!isProgressView(progressBody, jobId)) { setProblem("Progress could not open. Nothing was changed."); return; }
        setPlan(isPlan(planBody) ? planBody : null);
        setProgress(progressBody.progress);
      }).catch(() => { if (read === reads.current) setProblem("Progress could not open. Nothing was changed."); });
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

  async function record(task: PlanTask, kind: Kind, note: string, expectedVersion: number) {
    if (!plan || busy) return;
    setBusy(true);
    const command = { version: "v2-task-progress-command.v1", quoteRevisionId: plan.quoteRevisionId, scopeItemId: task.scopeItemId,
      taskKey: task.key, expectedVersion, kind, note: note.trim() };
    const payload = JSON.stringify(command);
    if (pending.current?.payload !== payload) pending.current = { payload, commandId: crypto.randomUUID() };
    try {
      const response = await fetch(`${jobPath}/task-progress`, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...command, commandId: pending.current.commandId }) });
      const body = await response.json().catch(() => null) as { code?: string } | null;
      if (response.ok) {
        pending.current = null;
        setProblem(null);
        setOpen(null);
        // Tomorrow's check reads progress: tell it, and the rest of the page, that the job changed.
        window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId } }));
      } else {
        if (response.status === 409) pending.current = null;
        setProblem(MESSAGES[body?.code ?? ""] ?? "Progress could not be saved. Nothing was recorded.");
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
      {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
      <p>Recording progress never marks proof, completion or payment. Tomorrow&apos;s check counts a task marked Done as finished.</p>
      {plan && <ul className="list">
        {plan.tasks.map(task => {
          const id = `${task.scopeItemId}/${task.key}`;
          const row = latest.get(id);
          const next = row?.version ?? 0;
          return <li key={id} data-testid="task-progress-row">
            <div><strong>{task.title}</strong> {row && <span data-testid="task-progress-status"><Tag tone={BADGE[row.kind][0]}>{BADGE[row.kind][1]}</Tag></span>}</div>
            {row?.note && <p>{row.note}</p>}
            {open?.id === id
              ? <form onSubmit={event => { event.preventDefault(); void record(task, open.kind, String(new FormData(event.currentTarget).get("note") ?? ""), next); }}>
                <label>{open.kind === "blocked" ? "What is blocking it?" : "What changed?"}
                  <textarea name="note" required maxLength={2000} rows={2}/></label>
                <div className="form-actions">
                  <button type="button" className="btn small" onClick={() => setOpen(null)} disabled={busy}>Cancel</button>
                  <button className="btn small primary" disabled={busy}>Save</button>
                </div>
              </form>
              : <div className="form-actions">
                <button type="button" className="btn small" disabled={busy} onClick={() => void record(task, "done", "", next)}
                  aria-label={`Mark ${task.title} done`}>Done</button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setOpen({ id, kind: "blocked" })}
                  aria-label={`Mark ${task.title} blocked`}>Blocked</button>
                <button type="button" className="btn small" disabled={busy} onClick={() => setOpen({ id, kind: "changed" })}
                  aria-label={`Mark ${task.title} changed`}>Changed</button>
              </div>}
          </li>;
        })}
      </ul>}
    </div>
  </Card>;
}
