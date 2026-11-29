"use client";

import { useEffect, useState } from "react";
import { Note, shortDate } from "../../../designed-ui";

// V2-E5A: the plan-clashes route's JSON, as this warning reads it. Client code keeps server packages out.
type Clash = { jobTitle: string; scheduledDate: string };
type ClashView = { tasks: { scopeItemId: string; taskKey: string; clashes: Clash[] }[] };
type TaskRef = { scopeItemId: string; key: string };

// The Plan card shows one warning per task. They share one read per plan version, so a plan
// of many tasks makes one request. The read is dropped soon after, so a later mount reads afresh.
const reads = new Map<string, Promise<ClashView | null>>();
export function readClashes(jobId: string, version: number, round = 0) {
  const key = `${jobId}@${version}#${round}`;
  let read = reads.get(key);
  if (!read) {
    read = fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/plan-clashes`, { cache: "no-store" })
      // A dropped connection can fail after the headers arrive, so reading the body is caught too.
      .then(response => response.ok ? response.json() as Promise<ClashView> : null).catch(() => null);
    reads.set(key, read);
    void read.finally(() => setTimeout(() => reads.delete(key), 1_000));
  }
  return read;
}

export function clashesFor(view: ClashView | null, task: TaskRef): Clash[] {
  return view?.tasks.find(row => row.scopeItemId === task.scopeItemId && row.taskKey === task.key)?.clashes ?? [];
}

export function clashText(clashes: readonly Clash[]) {
  const jobs = clashes.map(clash => `${clash.jobTitle} (${shortDate(clash.scheduledDate) || clash.scheduledDate})`);
  return `Also booked that day on ${jobs.join(", ")}. Check before you confirm the day; you can still save this plan.`;
}

// Another job's plan can change while this one stays open, so the check is read again each time the
// page comes back into view. A return bumps one shared round, so every warning on the card still shares
// one read. Focus and visibilitychange often fire together, so returns within a second count once.
let round = 0, returnedAt = -Infinity;
export function pageReturned(now: number) {
  if (now - returnedAt >= 1_000) { round += 1; returnedAt = now; }
  return round;
}
function useReturns() {
  const [seen, setSeen] = useState(round);
  useEffect(() => {
    const recheck = () => { if (document.visibilityState === "visible") setSeen(pageReturned(Date.now())); };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => { window.removeEventListener("focus", recheck); document.removeEventListener("visibilitychange", recheck); };
  }, []);
  return seen;
}

/** A warning only. It never blocks an edit, and shows nothing if the check can't be read. */
export function PlanClashWarning({ jobId, task, version }: { jobId: string; task: TaskRef; version: number }) {
  const [clashes, setClashes] = useState<Clash[]>([]);
  const round = useReturns();
  const { scopeItemId, key } = task;
  useEffect(() => {
    let current = true;
    void readClashes(jobId, version, round).then(view => { if (current) setClashes(clashesFor(view, { scopeItemId, key })); });
    return () => { current = false; };
  }, [jobId, version, scopeItemId, key, round]);
  if (!clashes.length) return null;
  return <div role="note" data-testid="plan-clash-warning"><Note tone="warning">{clashText(clashes)}</Note></div>;
}
