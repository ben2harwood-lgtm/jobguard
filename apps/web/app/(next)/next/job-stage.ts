import type { JobFacts } from "../../(designed)/designed-ui";
import type { JobSummary } from "../../lib/contracts";

/** The five stages of the design brief, and where each saved job status sits on them. */
export const STAGES = ["Quote", "Plan", "Run", "Change", "Close"] as const;
export type JobStage = { now: number; done: boolean };

/** Null for a job that did not go ahead: it has no stage. A live job with a saved extra waiting is at Change. */
export function jobStage(job: Pick<JobSummary, "status">, facts: JobFacts | undefined): JobStage | null {
  const at = (now: number, done = false) => ({ now, done });
  switch (job.status) {
    case "draft":
    case "quoting": return at(0);
    case "accepted": return at(1);
    case "live": return at(facts?.value?.catchAttention.length ? 3 : 2);
    case "invoiced": return at(4);
    case "paid": return at(4, true);
    case "lost": return null;
  }
}

export const isFinished = (job: Pick<JobSummary, "status">) => job.status === "paid" || job.status === "lost";

const GROUP: Record<JobSummary["status"], number> = { live: 1, accepted: 2, quoting: 3, draft: 3, invoiced: 4, paid: 5, lost: 5 };

/** Jobs with something waiting first, in the order given; then by status. Equal jobs keep the read's order. */
export function jobsInOrder(jobs: readonly JobSummary[], waiting: readonly string[]) {
  const rank = (job: JobSummary) => waiting.includes(job.id) ? waiting.indexOf(job.id) - waiting.length : GROUP[job.status];
  return [...jobs].sort((a, b) => rank(a) - rank(b));
}

export function jobsHeading(jobs: readonly Pick<JobSummary, "status">[]) {
  const on = jobs.filter(job => !isFinished(job)).length;
  if (on === 0) return "No jobs on yet.";
  return on === 1 ? "One job on." : `${on} jobs on.`;
}
