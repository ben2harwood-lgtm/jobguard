"use client";
// CW-13: money at risk, on the job header and on Today. One plain line for each thing that applies, each linking to the
// place to fix it. Every figure is read from what is already stored (approved extras, the work state, the payment
// schedule and its stage invoices); nothing is summed into a new stored figure, and nothing shows when nothing applies.
import { useEffect, useState } from "react";
import { z } from "zod";
import { jobWorkStateReadV1 } from "@jobguard/core";
import { workStateView } from "../ui/job-work-state-view";
import { money, onJobRefresh, type JobFacts } from "./designed-ui";

export type MoneyAtRiskLine = { text: string; href: string };
type CatchRow = NonNullable<JobFacts["value"]>["catchAttention"][number];
export type MoneyAtRiskWork = { finishedOn: string | null; locked: boolean; closed: boolean };
export type MoneyAtRiskStage = { label: string; amount: string; status: "due" | "planned";
  trigger: { kind: string; date?: string | undefined } };
export type MoneyAtRiskSchedule = { quoteRevisionId: string; stages: readonly MoneyAtRiskStage[] };
export type MoneyAtRiskInput = {
  jobId: string; today: string;
  extras: readonly CatchRow[] | null | undefined;
  /** The job value's approved extras (net pence) and whether any customer invoice exists, from the same read. */
  approvedExtrasPence?: number | null | undefined;
  invoiced?: boolean | null | undefined;
  work: MoneyAtRiskWork | null;
  schedule: MoneyAtRiskSchedule | null;
  /** The stage invoices already issued, or null when they could not be read (then no stage line is shown). */
  issuedStages: readonly { quoteRevisionId: string; stageIndex: number }[] | null;
};

const londonDate = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric",
  month: "2-digit", day: "2-digit" }).format(at);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
const days = (count: number) => count === 1 ? "1 day" : `${count} days`;

/** A stage amount as stored ("1200.00", pounds and pence, ex-VAT) in whole pence, or null if it is not that shape. */
export function stagePence(amount: string): number | null {
  const match = /^(\d{1,10})\.(\d{2})$/u.exec(amount);
  return match ? Number(match[1]) * 100 + Number(match[2]) : null;
}

export function moneyAtRisk(input: MoneyAtRiskInput): MoneyAtRiskLine[] {
  const { jobId, today } = input;
  const lines: MoneyAtRiskLine[] = [];
  // Before any invoice (no customer invoice and no stage invoice), every approved extra is on no invoice: the job
  // value's own approved-extras figure. Once billing has started, only the extras Final Check found are known to be on
  // no invoice (an extra can be shared across stage invoices), so the line names them as found.
  const noInvoiceYet = input.invoiced === false && input.issuedStages !== null && input.issuedStages.length === 0;
  const ready = (input.extras ?? []).filter(row => row.status === "ready_to_invoice" && row.pence !== null && row.pence > 0);
  if (noInvoiceYet && input.approvedExtrasPence && input.approvedExtrasPence > 0) {
    lines.push({ text: `${money(input.approvedExtrasPence)} of approved extras not on any invoice yet (ex-VAT)`, href: `/jobs/${jobId}/work#variations-title` });
  } else if (ready.length) {
    const pence = ready.reduce((sum, row) => sum + row.pence!, 0);
    lines.push({ text: `${money(pence)} of extras we found, not on any invoice yet (ex-VAT)`, href: `/jobs/${jobId}/work#variation-${ready[0]!.id}` });
  }
  const work = input.work;
  if (work?.finishedOn && !work.locked && !work.closed) {
    const since = Math.max(0, daysBetween(work.finishedOn, today));
    lines.push({ text: since ? `Final account not done, ${days(since)} since you finished` : "Final account not done: you finished today",
      href: `/jobs/${jobId}/work#final-account-title` });
  }
  if (input.schedule && input.issuedStages) {
    const { quoteRevisionId, stages } = input.schedule;
    stages.forEach((stage, index) => {
      if (stage.status !== "due") return;
      if (input.issuedStages!.some(row => row.quoteRevisionId === quoteRevisionId && row.stageIndex === index)) return;
      const pence = stagePence(stage.amount);
      if (pence === null || pence <= 0) return;
      const date = stage.trigger.kind === "date" ? stage.trigger.date : undefined;
      const late = date ? daysBetween(date, today) : 0;
      lines.push({ text: `${stage.label} (${money(pence)} ex-VAT) ${late > 0 ? `due ${days(late)} ago` : "is due"}, not invoiced yet`,
        href: `/jobs/${jobId}/money#payment-schedule-heading` });
    });
  }
  return lines;
}

const scheduleReadV1 = z.object({ jobId: z.string(), quoteRevisionId: z.string(), schedule: z.object({ stages: z.array(z.object({
  label: z.string(), amount: z.string(), status: z.enum(["due", "planned"]),
  trigger: z.object({ kind: z.string(), date: z.string().optional() }) })) }).nullable() });
const stageInvoicesReadV1 = z.object({ stageInvoices: z.array(z.object({ quoteRevisionId: z.string(), stageIndex: z.number().int() })) });

async function readJson(url: string, signal: AbortSignal) {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("UNAVAILABLE");
  return response.json() as Promise<unknown>;
}

/** Reads what each job needs. A read that fails leaves its line out: a guess is never shown as money at risk. */
async function readJob(job: { id: string; status: string }, signal: AbortSignal, v2: boolean) {
  const path = `/api/jobs/${encodeURIComponent(job.id)}`;
  const optional = async <T,>(read: () => Promise<T>) => { try { return await read(); } catch { return null; } };
  const [work, schedule, issuedStages] = await Promise.all([
    job.status === "live" ? optional(async () => {
      const saved = jobWorkStateReadV1.parse(await readJson(`${path}/work-state`, signal));
      if (saved.jobId !== job.id) throw new Error("WRONG_JOB_RESPONSE");
      const view = workStateView(saved);
      const marker = view.events.find(event => event.id === view.finishedMarkerId);
      return { finishedOn: marker ? londonDate(new Date(marker.factAt)) : null, locked: view.locked, closed: view.closedEventId !== null };
    }) : null,
    // The payment schedule and stage invoices are local-V2 reads.
    v2 && (job.status === "accepted" || job.status === "live") ? optional(async () => {
      const read = scheduleReadV1.parse(await readJson(`${path}/payment-schedule`, signal));
      if (read.jobId !== job.id) throw new Error("WRONG_JOB_RESPONSE");
      return read.schedule ? { quoteRevisionId: read.quoteRevisionId, stages: read.schedule.stages } : null;
    }) : null,
    // Outside local V2 there are no stage invoices.
    !v2 ? [] : job.status === "accepted" || job.status === "live" || job.status === "invoiced" ? optional(async () =>
      stageInvoicesReadV1.parse(await readJson(`${path}/stage-invoices`, signal)).stageInvoices) : null,
  ]);
  return { work, schedule, issuedStages };
}

/** Money at risk for each job, keyed by job id; null while loading. Jobs that can't have any are not read. */
export function useMoneyAtRisk(jobs: readonly { id: string; status: string }[] | null, facts: Record<string, JobFacts> | null) {
  const v2 = process.env.NEXT_PUBLIC_JOBGUARD_V2_PROFIT === "1";
  const wanted = (jobs ?? []).filter(job => ["accepted", "live", "invoiced"].includes(job.status));
  const key = JSON.stringify(wanted.map(job => [job.id, job.status]));
  const [read, setRead] = useState<{ key: string; jobs: Record<string, Awaited<ReturnType<typeof readJob>>> } | null>(null);
  useEffect(() => {
    const list = JSON.parse(key) as [string, string][];
    let controller = new AbortController();
    const load = () => {
      controller.abort(); controller = new AbortController();
      const signal = controller.signal;
      void Promise.all(list.map(async ([id, status]) => [id, await readJob({ id, status }, signal, v2)] as const))
        .then(entries => { if (!signal.aborted) setRead({ key, jobs: Object.fromEntries(entries) }); });
    };
    load();
    const stop = onJobRefresh(list.map(([id]) => id), load);
    return () => { controller.abort(); stop(); };
  }, [key, v2]);
  if (!jobs || read?.key !== key) return null;
  const today = londonDate(new Date());
  return Object.fromEntries(wanted.map(job => [job.id, moneyAtRisk({ jobId: job.id, today, extras: facts?.[job.id]?.value?.catchAttention,
    approvedExtrasPence: facts?.[job.id]?.value?.approvedExtras.pence,
    invoiced: facts?.[job.id]?.value ? facts[job.id]!.value!.invoicedGross.pence !== null : null,
    work: read.jobs[job.id]?.work ?? null, schedule: read.jobs[job.id]?.schedule ?? null,
    issuedStages: read.jobs[job.id]?.issuedStages ?? null })]));
}

export function MoneyAtRiskList({ lines, testId = "money-at-risk" }: { lines: readonly MoneyAtRiskLine[] | undefined; testId?: string }) {
  if (!lines?.length) return null;
  return <ul className="money-at-risk" data-testid={testId} aria-label="Money to sort out">
    {lines.map(line => <li key={line.text}><a href={line.href}>{line.text}</a></li>)}
  </ul>;
}
