"use client";

import { useEffect, useState } from "react";
import { Note, shortDate } from "../../../designed-ui";

// V2-E5A: the plan-clashes route's JSON, as this warning reads it. Client code keeps server packages out.
type Clash = { jobTitle: string; scheduledDate: string };
type ClashView = { version: "v2-plan-clashes.v1"; jobId: string;
  tasks: { scopeItemId: string; taskKey: string; scheduledDate: string; clashes: Clash[] }[] };
type TaskRef = { scopeItemId: string; key: string; scheduledDate?: string | null | undefined };

const text = (value: unknown) => typeof value === "string";
/** Only a reply of the versioned shape, for the job asked about, is shown. Anything else shows nothing. */
export function isClashView(value: unknown, jobId: string): value is ClashView {
  const view = value as ClashView | null;
  return view?.version === "v2-plan-clashes.v1" && view.jobId === jobId && Array.isArray(view.tasks)
    && view.tasks.every(row => row && text(row.scopeItemId) && text(row.taskKey) && text(row.scheduledDate)
      && Array.isArray(row.clashes) && row.clashes.every(clash => clash && text(clash.jobTitle) && text(clash.scheduledDate)));
}

// The Plan card shows one warning per task. They share one read per plan version, so a plan
// of many tasks makes one request. The read is dropped soon after, so a later mount reads afresh.
const reads = new Map<string, Promise<ClashView | null>>();
export function readClashes(jobId: string, version: number, round = 0) {
  const key = `${jobId}@${version}#${round}`;
  let read = reads.get(key);
  if (!read) {
    read = fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/plan-clashes`, { cache: "no-store" })
      // A dropped connection can fail after the headers arrive, so reading the body is caught too.
      .then(async response => {
        const body: unknown = response.ok ? await response.json() : null;
        return isClashView(body, jobId) ? body : null;
      }).catch(() => null);
    reads.set(key, read);
    void read.finally(() => setTimeout(() => reads.delete(key), 1_000));
  }
  return read;
}

// A clash is shown only beside the day it is for. If this card still shows an older day than the
// check read (the plan was edited elsewhere), it shows nothing rather than a warning for another day.
export function clashesFor(view: ClashView | null, task: TaskRef): Clash[] {
  return view?.tasks.find(row => row.scopeItemId === task.scopeItemId && row.taskKey === task.key
    && row.scheduledDate === task.scheduledDate)?.clashes ?? [];
}

export function clashText(clashes: readonly Clash[]) {
  const jobs = clashes.map(clash => `${clash.jobTitle} (${shortDate(clash.scheduledDate) || clash.scheduledDate})`);
  return `Also booked that day on ${jobs.join(", ")}. Check before you confirm the day; you can still save this plan.`;
}

// Another job's plan can change while this one stays open, so the check is read again each time the
// page comes back into view. The focus and visibilitychange events of one return, from every warning on
// the card, are gathered for a moment into one new round, so they share one read. Every return after
// that round has started gets a round of its own, so no return is ever dropped.
let round = 0, gathering: ReturnType<typeof setTimeout> | null = null;
const watchers = new Set<(round: number) => void>();
export function pageReturned() {
  gathering ??= setTimeout(() => { gathering = null; round += 1; watchers.forEach(watch => watch(round)); }, 50);
}
export function watchReturns(watch: (round: number) => void) {
  watchers.add(watch);
  return () => { watchers.delete(watch); };
}
function useReturns() {
  const [seen, setSeen] = useState(round);
  useEffect(() => {
    const recheck = () => { if (document.visibilityState === "visible") pageReturned(); };
    const unwatch = watchReturns(setSeen);
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => { unwatch(); window.removeEventListener("focus", recheck); document.removeEventListener("visibilitychange", recheck); };
  }, []);
  return seen;
}

/** A warning only. It never blocks an edit, and shows nothing if the check can't be read. */
export function PlanClashWarning({ jobId, task, version }: { jobId: string; task: TaskRef; version: number }) {
  const [clashes, setClashes] = useState<Clash[]>([]);
  const round = useReturns();
  const { scopeItemId, key, scheduledDate } = task;
  useEffect(() => {
    let current = true;
    void readClashes(jobId, version, round).then(view => {
      if (current) setClashes(clashesFor(view, { scopeItemId, key, scheduledDate }));
    });
    return () => { current = false; };
  }, [jobId, version, scopeItemId, key, scheduledDate, round]);
  if (!clashes.length) return null;
  return <div role="note" data-testid="plan-clash-warning"><Note tone="warning">{clashText(clashes)}</Note></div>;
}
