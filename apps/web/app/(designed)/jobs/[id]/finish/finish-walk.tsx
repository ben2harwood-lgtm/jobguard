"use client";
// CW-28: "Finish and bill", one walk from the work being done to the invoice. Every step is the existing screen and
// its existing command (finish on site, build the final account, lock and run Final Check, the Final Check finds,
// then the invoice in Money), so no sum or rule is added here; the walk only opens the step the job is at.
import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { jobWorkStateReadV1 } from "@jobguard/core";
import { JobWorkState } from "../../../../ui/job-work-state";
import { JobFinalAccount } from "../../../../ui/job-final-account";
import { FinalCheckReveal } from "../../../../ui/final-check-reveal";
import { workStateView } from "../../../../ui/job-work-state-view";
import { onJobRefresh } from "../../../designed-ui";

export type FinishState = { finished: boolean; locked: boolean; closed: boolean };
export type FinishStepId = "done" | "account" | "check" | "invoice";

export const FINISH_STEPS: readonly { id: FinishStepId; title: string }[] = [
  { id: "done", title: "1. Is all the work done?" },
  { id: "account", title: "2. Build the final account and check the lines" },
  { id: "check", title: "3. Final Check: anything you did and didn't bill" },
  { id: "invoice", title: "4. The invoice" },
];

/** The step the job is at: not finished, then the account until it is locked, then Final Check's finds. */
export function finishStep(state: FinishState | null): FinishStepId {
  if (!state?.finished && !state?.locked) return "done";
  if (!state.locked) return "account";
  return "check";
}

/**
 * The final account builds itself only while its step is the open one. Closed steps still mount inside <details>, so
 * without this a job not yet finished on site would get an account as soon as the walk opens.
 */
export const accountBuildsItself = (current: FinishStepId) => current === "account";

/**
 * Links inside the reused steps that point at a section of the Work tab (an extra to price or approve) are written as
 * bare fragments, which would go nowhere on this page. They open that section on the Work tab instead.
 */
export function workTabLink(jobId: string, href: string | null): string | null {
  return href && /^#variation-[\w-]+$/u.test(href) ? `/jobs/${jobId}/work${href}` : null;
}

function useWorkState(jobId: string) {
  const [state, setState] = useState<FinishState | null | undefined>(undefined);
  const read = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/work-state`, { cache: "no-store", signal });
      if (!response.ok) throw new Error("WORK_STATE_UNAVAILABLE");
      const saved = jobWorkStateReadV1.parse(await response.json());
      if (saved.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      const view = workStateView(saved);
      if (!signal.aborted) setState({ finished: view.finishedMarkerId !== null, locked: view.locked, closed: view.closedEventId !== null });
    } catch { if (!signal.aborted) setState(null); }
  }, [jobId]);
  useEffect(() => {
    let controller = new AbortController();
    const refresh = () => { controller.abort(); controller = new AbortController(); void read(controller.signal); };
    refresh();
    // Finishing on site and locking the final account save the job, which reads the state again.
    const stop = onJobRefresh([jobId], refresh);
    return () => { controller.abort(); stop(); };
  }, [jobId, read]);
  return state;
}

export function FinishSteps({ jobId, current, done, body }: { jobId: string; current: FinishStepId;
  done: ReadonlySet<FinishStepId>; body: (id: FinishStepId) => ReactNode }) {
  const router = useRouter();
  const openOnWork = (event: MouseEvent<HTMLElement>) => {
    const link = (event.target as Element | null)?.closest?.("a");
    const to = workTabLink(jobId, link?.getAttribute("href") ?? null);
    if (!to || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    router.push(to);
  };
  return <section className="finish-walk" aria-labelledby="finish-walk-title" data-testid="finish-walk" onClick={openOnWork}>
    <h2 id="finish-walk-title">Finish and bill</h2>
    <p>One step at a time, from the work being done to the invoice. Nothing is sent from here.</p>
    {FINISH_STEPS.map(step => <details key={`${step.id}:${current}`} id={`finish-${step.id}`} className="work-stage" open={step.id === current}>
      <summary><span>{step.title}</span>{done.has(step.id) && <small className="work-stage-chip">Done</small>}</summary>
      {body(step.id)}
    </details>)}
    <p><a href={`/jobs/${jobId}/work`}>Back to the job's work</a></p>
  </section>;
}

/** `practice` false (the V2 pilot): the Final Check step leaves out its practice tool and "(practice)" words (G1 walk, 28 Dec). */
export function FinishWalk({ jobId, practice = true }: { jobId: string; practice?: boolean }) {
  const state = useWorkState(jobId);
  const [checked, setChecked] = useState(false);
  if (state === undefined) return <p role="status">Loading the job…</p>;
  if (state?.closed) return <p role="status">This job is closed. Reopen it from the job's work to bill more.</p>;
  const step = checked && state?.locked ? "invoice" : finishStep(state);
  const done = new Set<FinishStepId>([
    ...(state?.finished || state?.locked ? ["done" as const] : []),
    ...(state?.locked ? ["account" as const] : []),
    ...(checked && state?.locked ? ["check" as const] : []),
  ]);
  return <FinishSteps jobId={jobId} current={step} done={done} body={id => {
    if (id === "done") return <JobWorkState designed jobId={jobId}/>;
    if (id === "account") return <JobFinalAccount designed autoBuild={accountBuildsItself(step)} jobId={jobId}/>;
    if (id === "check") return <>
      <FinalCheckReveal designed jobId={jobId} practice={practice}/>
      <div className="form-actions"><button type="button" className="btn primary" style={{ minHeight: 48 }} disabled={!state?.locked}
        onClick={() => setChecked(true)}>{state?.locked ? "Next: the invoice" : "Lock the final account first"}</button></div>
    </>;
    return <div className="card-body form">
      <p>The invoice is made from the locked final account in Money. Issuing it there is your choice; nothing is sent from this walk.</p>
      <a className="btn primary wide" style={{ minHeight: 48 }} href={`/jobs/${jobId}/money#customer-invoices`}>Open the invoice</a>
    </div>;
  }}/>;
}
