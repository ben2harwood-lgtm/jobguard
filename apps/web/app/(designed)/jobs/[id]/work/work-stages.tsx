"use client";

// CW-09 (UX-4): the Work tab folds into stages. The stage the job is at opens; every other stage is a one-line
// header the builder taps to open. Layout only: every section keeps its own logic, and a link to any section
// (#quote, #work-plan, #variations-title, …) opens the stage around it.
import { useEffect, type ReactNode } from "react";
import type { JobSummary } from "../../../../lib/contracts";

export type WorkStageId = "job" | "plan" | "site" | "more";
export type WorkStageContent = Partial<Record<WorkStageId, ReactNode>>;
export const WORK_STAGES: readonly (readonly [WorkStageId, string])[] = [
  ["job", "Quote, extras and final account"],
  ["plan", "Plan and crew"],
  ["site", "On site"],
  ["more", "More for this job"],
];

/** The one stage that opens for a job. An accepted job with a work plan opens the plan; everything else opens the
 *  job's quote, extras and final account, where its next money step is. */
export function openWorkStage(status: JobSummary["status"], planned: boolean, stages: WorkStageContent): WorkStageId {
  return status === "accepted" && planned && stages.plan ? "plan" : "job";
}

/** Open every closed fold around the element the address points at, then show it (waiting up to 2 minutes while the
 *  section loads: the job workspace reloads its saved job on every address change). */
export function revealHash(hash: string): () => void {
  let id: string;
  try { id = decodeURIComponent(hash.slice(1)); } catch { return () => {}; }
  if (!id) return () => {};
  let tries = 0;
  const reveal = () => {
    const target = document.getElementById(id);
    if (!target) return false;
    let opened = false;
    for (let fold = target.parentElement?.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) {
      if (!fold.open) { fold.open = true; opened = true; }
    }
    if (opened || tries++ === 0) target.scrollIntoView({ block: "start" });
    return true;
  };
  if (reveal()) return () => {};
  const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
  observer.observe(document.body, { childList: true, subtree: true });
  const timeout = window.setTimeout(() => observer.disconnect(), 120_000);
  return () => { observer.disconnect(); window.clearTimeout(timeout); };
}

export function WorkStages({ status, planned, stages, chips = {} }: { status: JobSummary["status"]; planned: boolean;
  stages: WorkStageContent; chips?: Partial<Record<WorkStageId, string | null>> }) {
  const open = openWorkStage(status, planned, stages);
  useEffect(() => {
    let stop = revealHash(window.location.hash);
    const changed = () => { stop(); stop = revealHash(window.location.hash); };
    window.addEventListener("hashchange", changed);
    return () => { stop(); window.removeEventListener("hashchange", changed); };
  }, []);
  return <div className="work-stages" data-testid="work-stages">
    {WORK_STAGES.filter(([id]) => stages[id]).map(([id, title]) => <details key={id} id={`stage-${id}`} className="work-stage" open={id === open}>
      <summary><span>{title}</span>{chips[id] ? <small className="work-stage-chip">{chips[id]}</small> : null}</summary>
      {id === "job"
        // V2-SQ-I-1 (copied from #918): the work page wraps its own legacy panels, so its designed cards are not inside one.
        ? <section className="job-work-tools" aria-label="Job workspace">{stages.job}</section>
        : <div className="work-stage-body">{stages[id]}</div>}
    </details>)}
  </div>;
}
