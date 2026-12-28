"use client";

import { useEffect, useRef, useState } from "react";
import { Note, shortDate } from "../../../designed-ui";

// V2-E5A: the plan-clashes route's JSON, as this warning reads it. Client code keeps server packages out.
type Clash = { jobTitle: string; scheduledDate: string };
// DF-3: away says the task's crew member is off that day. An older reply without it shows no away warning.
type Away = "day_off" | "not_working_day";
type ClashView = { version: "v2-plan-clashes.v1"; jobId: string;
  tasks: { scopeItemId: string; taskKey: string; scheduledDate: string; clashes: Clash[]; away?: Away; unchecked?: string[] }[] };
type TaskRef = { scopeItemId: string; key: string; scheduledDate?: string | null | undefined };

const text = (value: unknown) => typeof value === "string";
/** Only a reply of the versioned shape, for the job asked about, is shown. Anything else shows nothing. */
export function isClashView(value: unknown, jobId: string): value is ClashView {
  const view = value as ClashView | null;
  return view?.version === "v2-plan-clashes.v1" && view.jobId === jobId && Array.isArray(view.tasks)
    && view.tasks.every(row => row && text(row.scopeItemId) && text(row.taskKey) && text(row.scheduledDate)
      && Array.isArray(row.clashes) && row.clashes.every(clash => clash && text(clash.jobTitle) && text(clash.scheduledDate))
      && (row.away === undefined || row.away === "day_off" || row.away === "not_working_day")
      && (row.unchecked === undefined || (Array.isArray(row.unchecked) && row.unchecked.every(text))));
}

/** One read of the check. Anything but an OK reply of the right shape, for this job, gives null. */
export async function readClashes(jobId: string): Promise<ClashView | null> {
  try {
    const response = await fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/plan-clashes`, { cache: "no-store" });
    // A dropped connection can fail after the headers arrive, so reading the body is inside the try.
    const body: unknown = response.ok ? await response.json() : null;
    return isClashView(body, jobId) ? body : null;
  } catch {
    return null;
  }
}

// A clash is shown only beside the day it is for. If this card still shows an older day than the
// check read (the plan was edited elsewhere), it shows nothing rather than a warning for another day.
const rowFor = (view: ClashView | null, task: TaskRef) => view?.tasks.find(row => row.scopeItemId === task.scopeItemId
  && row.taskKey === task.key && row.scheduledDate === task.scheduledDate);
export function clashesFor(view: ClashView | null, task: TaskRef): Clash[] {
  return rowFor(view, task)?.clashes ?? [];
}
/** DF-3: the same rule for the away warning: only beside the day the check read. */
export function awayFor(view: ClashView | null, task: TaskRef): Away | null {
  return rowFor(view, task)?.away ?? null;
}

/** H1 CL-08: other jobs booking this task's crew whose plan couldn't be read, only beside the day the check read. */
export function uncheckedFor(view: ClashView | null, task: TaskRef): string[] {
  return rowFor(view, task)?.unchecked ?? [];
}
export const uncheckedText = (titles: readonly string[]) =>
  `Couldn't check ${titles.join(", ")} for a clash just now. Check that job before you confirm the day; you can still save this plan.`;

export const awayText = (away: Away) => away === "day_off"
  ? "This crew member has that day off. Check before you confirm the day; you can still save this plan."
  : "That isn't one of this crew member's working days. Check before you confirm the day; you can still save this plan.";

export function clashText(clashes: readonly Clash[]) {
  const jobs = clashes.map(clash => `${clash.jobTitle} (${shortDate(clash.scheduledDate) || clash.scheduledDate})`);
  return `Also booked that day on ${jobs.join(", ")}. Check before you confirm the day; you can still save this plan.`;
}

/** Gathers the events of one return to the page (focus and visibilitychange often fire together). */
export function gatherReturns(onReturn: () => void, wait = 50) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    returned() { timer ??= setTimeout(() => { timer = null; onReturn(); }, wait); },
    stop() { if (timer) clearTimeout(timer); timer = null; },
  };
}

/**
 * The Plan card owns one clash read. It reads the check again after every plan read, so a save, a
 * lifecycle change on this tab (such as a cancelled acceptance) or a refreshed plan all re-check. When the
 * page comes back into view it re-reads the plan itself, so the days shown and the check agree. If that
 * re-read fails (refreshPlan resolves false), the last answer is dropped, and so is any read still in flight,
 * because the days it was for may have changed. Each answer belongs to the plan read it followed and is
 * hidden as soon as the card shows another one (a reassigned crew member, say). Only the newest read is kept.
 */
export function usePlanClashes(jobId: string, plan: object | null | undefined, refreshPlan: () => Promise<boolean>) {
  const [answer, setAnswer] = useState<{ plan: object; view: ClashView | null } | null>(null);
  const latest = useRef(0);
  useEffect(() => {
    if (!plan) { latest.current++; setAnswer(null); return; }
    const read = ++latest.current;
    void readClashes(jobId).then(view => { if (read === latest.current) setAnswer({ plan, view }); });
    return () => { latest.current++; };
  }, [jobId, plan]);
  useEffect(() => {
    const returns = gatherReturns(() => void refreshPlan().then(fresh => {
      if (!fresh) { latest.current++; setAnswer(null); }
    }));
    const page = typeof document === "undefined" ? null : document;
    const recheck = () => { if (!page || page.visibilityState === "visible") returns.returned(); };
    window.addEventListener("focus", recheck);
    page?.addEventListener("visibilitychange", recheck);
    return () => { returns.stop(); window.removeEventListener("focus", recheck); page?.removeEventListener("visibilitychange", recheck); };
  }, [refreshPlan]);
  return answer && answer.plan === plan ? answer.view : null;
}

/** A warning only. It never blocks an edit. The card picks each task's clashes at render time, for the day it shows. */
export function PlanClashWarning({ clashes, away = null, unchecked = [] }: { clashes: readonly Clash[]; away?: Away | null;
  unchecked?: readonly string[] }) {
  return <>
    {!!clashes.length && <div role="note" data-testid="plan-clash-warning"><Note tone="warning">{clashText(clashes)}</Note></div>}
    {!!unchecked.length && <div role="note" data-testid="plan-clash-unchecked"><Note tone="warning">{uncheckedText(unchecked)}</Note></div>}
    {away && <div role="note" data-testid="plan-away-warning"><Note tone="warning">{awayText(away)}</Note></div>}
  </>;
}
