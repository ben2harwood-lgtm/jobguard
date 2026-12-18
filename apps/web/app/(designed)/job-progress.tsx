import type { JobSummary } from "../lib/contracts";

// CW-10: where the job is, at a glance, on every job screen. Display only, from the status and quote delivery the
// Overview already reads. A job that exists always has its first step under way, so the bar is never empty.
export const JOB_STEPS = ["Quote", "Agreed", "Work", "Final account", "Paid"] as const;
export type JobProgress = { done: number; next: string };

export function jobProgress(status: JobSummary["status"], delivery?: JobSummary["document"]["delivery"]): JobProgress | null {
  switch (status) {
    case "draft": return { done: 0, next: "finish the quote" };
    case "quoting": return delivery === "delivered" ? { done: 1, next: "the customer says yes to the quote" } : { done: 0, next: "send the quote" };
    case "accepted": return { done: 2, next: "plan the work" };
    case "live": return { done: 2, next: "finish the work, then build the final account" };
    case "invoiced": return { done: 4, next: "record the customer’s payment" };
    case "paid": return { done: 5, next: "" };
    case "lost": return null;
  }
}

export function JobProgressBar({ status, delivery }: { status: JobSummary["status"]; delivery?: JobSummary["document"]["delivery"] | undefined }) {
  const progress = jobProgress(status, delivery);
  if (!progress) return <p className="job-progress-note">This job did not go ahead. Its record is kept.</p>;
  const { done, next } = progress;
  // The fill reaches each finished step and runs a little past the middle of the one under way.
  const fill = Math.min(1, (done + 0.75) / JOB_STEPS.length);
  return <section className="job-progress" aria-label="Job progress" data-done={done}>
    <ol style={{ ["--job-progress-fill" as string]: `${Math.round(fill * 1000) / 10}%` }}>
      {JOB_STEPS.map((label, index) => {
        const state = index < done ? "done" : index === done ? "current" : "todo";
        return <li key={label} className={state} aria-current={state === "current" ? "step" : undefined}>
          <span aria-hidden="true">{state === "done" ? "✓" : ""}</span>
          <small>{label}<span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (under way)" : ""}</span></small>
        </li>;
      })}
    </ol>
    <p>{next ? <><strong>Next:</strong> {next}</> : <strong>Paid in full. Every step is done.</strong>}</p>
  </section>;
}
