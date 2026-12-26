"use client";

// DFY-1 "Done for you today": what the app itself did today, read from the lines its own work wrote (2369).
// Route: /api/done-for-you. The card is left out when there is nothing, while loading, and when the read fails.
import { useEffect, useState } from "react";
import { z } from "zod";
import type { JobSummary } from "../lib/contracts";
import { RailIcon, known } from "./designed-ui";
import styles from "./done-for-you.module.css";

const line = z.object({
  kind: z.enum(["prices_filled", "plan_drafted", "stage_due", "friday_drafted"]),
  jobId: z.uuid(), jobTitle: z.string(), count: z.number().int().positive().nullable(), at: z.iso.datetime(),
  week: z.string().nullable(), stage: z.number().int().positive().nullable(), sent: z.boolean().nullable(),
});
export const doneForYouV1 = z.object({ tenantId: z.uuid(), items: z.array(line) });
export type DoneForYouLine = z.infer<typeof line>;

/** null while loading or after a failure: either way the card stays out and says nothing. */
export async function readDoneForYou(pageSession: string | undefined, tenantId: string | undefined, signal?: AbortSignal): Promise<DoneForYouLine[] | null> {
  if (!pageSession || !tenantId) return null;
  try {
    const response = await fetch(`/api/done-for-you?tenantId=${encodeURIComponent(tenantId)}`, { cache: "no-store", headers: { "x-jobguard-page-session": pageSession }, ...(signal ? { signal } : {}) });
    if (!response.ok) return null;
    const data = doneForYouV1.parse(await response.json());
    return data.tenantId === tenantId ? data.items : null;
  } catch {
    return null;
  }
}

/** Rows read for one firm and page session. */
export type DoneForYouRead = { key: string; items: DoneForYouLine[] | null };
export const doneForYouKey = (tenantId: string, pageSession: string | undefined) => `${tenantId}\n${pageSession ?? ""}`;
/** Outside review P1 (22 Dec): rows show only for the firm and page session they were read under. After a switch,
 *  the last firm's rows are gone at once, not when the new read lands (which may never happen). */
export function doneForYouShown(read: DoneForYouRead | null, tenantId: string, pageSession: string | undefined) {
  return read && read.key === doneForYouKey(tenantId, pageSession) ? read.items : null;
}

export function useDoneForYou(tenantId: string, pageSession?: string) {
  const [read, setRead] = useState<DoneForYouRead | null>(null);
  useEffect(() => {
    const controller = new AbortController(), key = doneForYouKey(tenantId, pageSession);
    void readDoneForYou(pageSession, tenantId, controller.signal).then(items => { if (!controller.signal.aborted) setRead({ key, items }); });
    return () => controller.abort();
  }, [tenantId, pageSession]);
  return doneForYouShown(read, tenantId, pageSession);
}

/** "21 December" from the update's Monday (an ISO date). */
function weekOf(week: string) {
  const date = new Date(`${week}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? week : date.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "Europe/London" });
}

/** The bold line. It says what was done, never asks the builder to do anything, and names no money. */
export function doneForYouText(item: DoneForYouLine) {
  switch (item.kind) {
    case "prices_filled": return item.count === 1 ? "Filled in 1 price from your price list" : `Filled in ${item.count ?? 0} prices from your price list`;
    case "plan_drafted": return "Made a first work plan";
    // Past tense, as it happened: the line doesn't read whether the stage has since been paid (outside review P2).
    case "stage_due": return item.stage ? `Payment stage ${item.stage} became due` : "A payment stage became due";
    case "friday_drafted": return item.week ? `Wrote the Friday update for the week of ${weekOf(item.week)}` : "Wrote a Friday update";
  }
}

/** Each row opens the thing itself: the quote, the plan, the stages or the update. */
export function doneForYouHref(item: DoneForYouLine) {
  const job = `/jobs/${encodeURIComponent(item.jobId)}`;
  switch (item.kind) {
    case "prices_filled": return `${job}/work#quote`;
    case "plan_drafted": return `${job}/work#work-plan`;
    case "stage_due": return `${job}/money#payment-schedule-heading`;
    case "friday_drafted": return `${job}/friday-update`;
  }
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The grey line: customer, job · time, and "Not sent" on an update until it has been sent. */
export function doneForYouDetail(item: DoneForYouLine, job: Pick<JobSummary, "title" | "customerLabel"> | undefined) {
  const title = job?.title?.trim() || item.jobTitle;
  const customer = job ? known(job.customerLabel) : "";
  const parts = [customer ? `${customer}, ${title}` : title, clock.format(new Date(item.at))];
  if (item.kind === "friday_drafted" && item.sent !== true) parts.push("Not sent");
  return parts.join(" · ");
}

export function DoneForYouCard({ items, jobs }: { items: DoneForYouLine[] | null; jobs: JobSummary[] | null }) {
  const [all, setAll] = useState(false);
  if (!items?.length) return null;
  const shown = all ? items : items.slice(0, 4);
  return <section className={`rr-glass ${styles.card}`} aria-labelledby="done-for-you-title" data-testid="done-for-you">
    <h2 id="done-for-you-title">Done for you today</h2>
    <ul className={styles.rows}>{shown.map((item, index) => <li key={`${item.kind}:${item.jobId}:${item.at}:${index}`}>
      <a className={styles.row} href={doneForYouHref(item)}>
        <span className={styles.copy}><strong>{doneForYouText(item)}</strong><small>{doneForYouDetail(item, jobs?.find(job => job.id === item.jobId))}</small></span>
        <span className={styles.chevron} aria-hidden="true"><RailIcon name="chevron"/></span>
      </a>
    </li>)}</ul>
    {!all && items.length > 4 && <button type="button" className={styles.more} onClick={() => setAll(true)}>See all {items.length}</button>}
  </section>;
}

export const doneForYouColumn = styles.column;
