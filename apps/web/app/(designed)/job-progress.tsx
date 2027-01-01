"use client";

import { useCallback, useEffect, useState } from "react";
import { finalAccountResponseV1 } from "@jobguard/api/final-account-contracts";
import type { JobSummary } from "../lib/contracts";
import type { JobPaymentState } from "../lib/invoice-payment-state";
import { useLiveWork, type NextStepInput } from "./next-step";
import { onJobRefresh, readJson } from "./designed-ui";
import { finalAccountLockViewV1 } from "../ui/final-account-lock";
import { closeOutReadPath, finalAccountFromCloseOut, useV2CloseOut } from "../ui/close-out-route";
import { type IssueFacts, hasOpenExtras, issueWarning, readIssueFacts } from "../ui/v2-issue-warning";
import { practiceInvoiceResponseV1 } from "@jobguard/api/customer-invoice-contracts";

// CW-10: where the job is, at a glance, on every job screen. Display only, from the status and quote delivery the
// Overview already reads, and on a live job the saved site-work state the Next step button reads. A job that exists always has its first step under way, so the bar is never empty.
export const JOB_STEPS = ["Quote", "Agreed", "Work", "Final account", "Paid"] as const;
/** finished: the line when every step is done, if not "Paid in full" (a balance settled without cash). */
export type JobProgress = { done: number; next: string; finished?: string };
/**
 * Outside review A8.5 (26 Dec): what the final invoice leaves out. Only "clear" (read, and nothing agreed or changed after
 * the lock is off the invoice, and no Final Check finding undecided) lets the header say every step is done. Anything
 * not yet read, unreadable or for another job is "unknown".
 */
export type ExtrasAfterFinal = "clear" | "outstanding" | "unknown";
export const EXTRAS_OUTSTANDING_NEXT = "sort out the extras that aren’t on the invoice";
export const EXTRAS_UNKNOWN_NEXT = "check the extras in Work before you close the job";

export function jobProgress(status: JobSummary["status"], delivery?: JobSummary["document"]["delivery"], work?: NextStepInput["work"],
  payment?: JobPaymentState | null, extras: ExtrasAfterFinal = "unknown"): JobProgress | null {
  switch (status) {
    case "draft": return { done: 0, next: "finish the quote" };
    case "quoting": return delivery === "delivered" ? { done: 1, next: "the customer says yes to the quote" } : { done: 0, next: "send the quote" };
    case "accepted": return { done: 2, next: "plan the work" };
    case "live":
      // Close-area walk 23 Dec: issuing the final invoice leaves the job live (main never moves it on), so once the saved
      // invoices hold it, their payment decides the step, as the Next step button does. Unknown keeps the work step.
      // A8.8: "not_invoiced" covers deposit and stage invoices alone (jobPaymentFacts counts them only once a final invoice
      // exists), so a paid deposit never gets past this, and invoiceCount 0 is never taken as a final invoice either.
      if (payment && payment.state !== "not_invoiced" && payment.invoiceCount > 0) {
        if (["unpaid", "part_paid", "outstanding"].includes(payment.state)) return { done: 4, next: "record the customer’s payment" };
        // A8.5: nothing is owed on the invoices, but only extras confirmed clear make every step done.
        if (extras === "outstanding") return { done: 4, next: EXTRAS_OUTSTANDING_NEXT };
        if (extras !== "clear") return { done: 4, next: EXTRAS_UNKNOWN_NEXT };
        if (payment.state !== "paid") return { done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." };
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
  // The extras are read only once the invoices say nothing more is owed, which is the only time they change the header.
  const settled = status === "live" && !!payment && payment.invoiceCount > 0 && !["not_invoiced", "unpaid", "part_paid", "outstanding"].includes(payment.state);
  const extras = useExtrasAfterFinal(jobId, settled);
  return <JobProgressView progress={jobProgress(status, delivery, work, payment, extras)}/>;
}

/**
 * The close-out view the Money screen reads, judged by the same issueWarning as its note; unknown until read.
 * SUPP-INV: billedRevisions holds the final account revisions an extras invoice (any invoice after the first) was issued
 * for. When the current account is one of them, the extras added since the lock are on that invoice; what is still
 * waiting to join the account, a changed price on a locked line and an undecided Final Check finding are not.
 */
export function extrasAfterFinal(view: ReturnType<typeof finalAccountLockViewV1.parse> | null, facts: IssueFacts | null, billedRevisions: ReadonlySet<string> = new Set()): ExtrasAfterFinal {
  if (!view?.lock || !view.account || !facts) return "unknown";
  const warning = issueWarning(view);
  // Repair delta (26 Dec, A8.5): an unreadable locked snapshot is unknown before anything else, extras invoice or not.
  if (warning.changedUnknown) return "unknown";
  const unbilled = warning.unbilled.length > 0 && !billedRevisions.has(view.account.id);
  return unbilled || warning.changed.length || hasOpenExtras(facts) ? "outstanding" : "clear";
}

function useExtrasAfterFinal(jobId: string, enabled: boolean): ExtrasAfterFinal {
  const [extras, setExtras] = useState<{ jobId: string; value: ExtrasAfterFinal } | null>(null);
  const v2 = useV2CloseOut();
  const read = useCallback(async (signal: AbortSignal) => {
    const path = `/api/jobs/${encodeURIComponent(jobId)}/final-account`;
    try {
      const closeOut = v2 ? await readJson(closeOutReadPath(jobId, true, "final-account"), signal) : null;
      const final = finalAccountResponseV1.parse(closeOut ? finalAccountFromCloseOut(closeOut) : await readJson(path, signal));
      if (final.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      const lock = final.account ? finalAccountLockViewV1.parse(closeOut ?? await readJson(`${path}/lock`, signal)) : null;
      if (lock && lock.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      // The saved invoices: any after the first (the final one) is an extras invoice for the revision it names.
      const saved = practiceInvoiceResponseV1.parse(await readJson(`/api/jobs/${encodeURIComponent(jobId)}/customer-invoices`, signal));
      if (saved.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      const billed = new Set(saved.invoices.slice(1).map(invoice => invoice.finalAccountRevisionId));
      const facts = await readIssueFacts(lock, signal, readJson);
      if (!signal.aborted) setExtras({ jobId, value: extrasAfterFinal(lock, facts, billed) });
    } catch { if (!signal.aborted) setExtras({ jobId, value: "unknown" }); }
  }, [jobId, v2]);
  useEffect(() => {
    if (!enabled) { setExtras(null); return; }
    let controller = new AbortController();
    // Repair delta (26 Dec, A8.5): a refresh drops the last answer first, so a "clear" read before new extras were added
    // can't keep saying every step is done while the new read is on its way.
    const refresh = () => { controller.abort(); controller = new AbortController(); setExtras(null); void read(controller.signal); };
    refresh();
    const stop = onJobRefresh([jobId], refresh);
    return () => { controller.abort(); stop(); };
  }, [jobId, enabled, read]);
  return extras?.jobId === jobId ? extras.value : "unknown";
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
