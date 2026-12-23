"use client";

import type { JobSummary } from "../lib/contracts";
import type { JobPaymentState } from "../lib/invoice-payment-state";
import { useLiveWork, type NextStepInput } from "./next-step";

// CW-10: where the job is, at a glance, on every job screen. Display only, from the status and quote delivery the
// Overview already reads, and on a live job the saved site-work state the Next step button reads. A job that exists always has its first step under way, so the bar is never empty.
export const JOB_STEPS = ["Quote", "Agreed", "Work", "Final account", "Paid"] as const;
/** finished: the line when every step is done, if not "Paid in full" (a balance settled without cash). */
export type JobProgress = { done: number; next: string; finished?: string };

export function jobProgress(status: JobSummary["status"], delivery?: JobSummary["document"]["delivery"], work?: NextStepInput["work"],
  payment?: JobPaymentState | null): JobProgress | null {
  switch (status) {
    case "draft": return { done: 0, next: "finish the quote" };
    case "quoting": return delivery === "delivered" ? { done: 1, next: "the customer says yes to the quote" } : { done: 0, next: "send the quote" };
    case "accepted": return { done: 2, next: "plan the work" };
    case "live":
      // Close-area walk 23 Dec: issuing the final invoice leaves the job live (main never moves it on), so once the saved
      // invoices hold it, their payment decides the step, as the Next step button does. Unknown keeps the work step.
      if (payment && payment.state !== "not_invoiced") {
        if (["unpaid", "part_paid", "outstanding"].includes(payment.state)) return { done: 4, next: "record the customer’s payment" };
        if (payment.state === "credited" || payment.state === "zero_balance") return { done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." };
        return { done: 5, next: "" };
      }
      // Finishing on site or locking the final account moves it to the final account.
      if (work?.locked || work?.closed) return { done: 3, next: "run the Final Check, then issue the invoice" };
      if (work?.finished) return { done: 3, next: "build the final account" };
      return { done: 2, next: "finish the work, then build the final account" };
    case "invoiced": return { done: 4, next: "record the customer’s payment" };
    case "paid": return { done: 5, next: "" };
    case "lost": return null;
  }
}

export function JobProgressBar({ jobId, status, delivery, payment }: { jobId: string; status: JobSummary["status"];
  delivery?: JobSummary["document"]["delivery"] | undefined; payment?: JobPaymentState | null | undefined }) {
  const work = useLiveWork(jobId, status === "live");
  return <JobProgressView progress={jobProgress(status, delivery, work, payment)}/>;
}

export function JobProgressView({ progress }: { progress: JobProgress | null }) {
  if (!progress) return <p className="job-progress-note">This job did not go ahead. Its record is kept.</p>;
  const { done, next, finished } = progress;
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
    <p>{next ? <><strong>Next:</strong> {next}</> : <strong>{finished ?? "Paid in full. Every step is done."}</strong>}</p>
  </section>;
}
