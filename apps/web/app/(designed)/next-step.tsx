"use client";

// CW-04: one "Next step" button on a job's Work and Money tabs, chosen from the job state the Overview's
// "Next action" card already reads, plus the saved site-work state on a live job. It only links or scrolls:
// it never performs the step itself.
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { jobWorkStateReadV1 } from "@jobguard/core";
import type { JobSummary } from "../lib/contracts";
import { workStateView } from "../ui/job-work-state-view";
import { known, onJobRefresh, type JobFacts } from "./designed-ui";

export type NextStepInput = {
  jobId: string;
  status: JobSummary["status"];
  summary: JobSummary | null;
  facts?: JobFacts | undefined;
  /** The saved site-work state of a live job; null while it loads or if it can't be read. */
  work: { finished: boolean; locked: boolean; closed: boolean } | null;
  /** True when the job's Work tab carries the work plan (the full build); otherwise an accepted job starts from its quote. */
  planned?: boolean | undefined;
};
/** CW-28: "finish" is the Finish and bill walk, its own page under the job. */
export type NextStep = { label: string; tab: "work" | "money" | "finish"; anchor: string };

/** The one next step for a job, or null when there is nothing to send the builder to. */
export function nextStep({ jobId, status, summary, facts, work, planned }: NextStepInput): NextStep | null {
  const catchAction = facts?.value?.catchAttention[0];
  if (catchAction) return { label: "Review the saved extra", tab: "work", anchor: `#variation-${catchAction.id}` };
  switch (status) {
    case "draft":
    case "quoting": {
      if (summary && (!known(summary.customerLabel) || !known(summary.siteLabel))) return { label: "Add customer and site", tab: "work", anchor: `#parties-${jobId}` };
      const delivery = summary?.document.delivery;
      if (delivery === "queued" || delivery === "outcome_unknown") return { label: "Check the quote was sent", tab: "work", anchor: "#quote" };
      if (status === "quoting" && delivery === "delivered") return { label: "See the sent quote", tab: "work", anchor: "#quote" };
      return { label: "Price and send the quote", tab: "work", anchor: "#quote" };
    }
    case "accepted": return planned ? { label: "Plan the work", tab: "work", anchor: "#work-plan" } : { label: "Start the job", tab: "work", anchor: "#quote" };
    case "live": {
      if (work?.closed) return null;
      // Issuing and paying invoices leave a live job live: once an invoice exists, its payment decides the step.
      const paid = facts?.payment?.state;
      if (paid && paid !== "not_invoiced") return ["unpaid", "part_paid", "outstanding"].includes(paid)
        ? { label: "Record a payment", tab: "money", anchor: "#customer-invoices" } : { label: "See the money trail", tab: "money", anchor: "#customer-invoices" };
      // Only a Final Check known to be clear sends the builder to the invoice; unknown checks open the Final Check.
      // CW-28: once the work is finished, the walk takes the builder through the final account and Final Check.
      if (work?.locked) return facts?.blocker || !facts?.checksAvailable ? { label: "Finish and bill", tab: "finish", anchor: "#finish-check" }
        : { label: "Issue the invoice", tab: "money", anchor: "#customer-invoices" };
      if (work?.finished) return { label: "Finish and bill", tab: "finish", anchor: "" };
      return { label: "Log an extra", tab: "work", anchor: "#variations-title" };
    }
    case "invoiced": return { label: "Record a payment", tab: "money", anchor: "#customer-invoices" };
    case "paid": return { label: "See the money trail", tab: "money", anchor: "#customer-invoices" };
    case "lost": return null;
  }
}

// Anchors the Work page's own workspace scrolls to when the hash changes; anything else is scrolled here.
const WORKSPACE_ANCHORS = new Set(["#quote", "#variations-title", "#final-account-title"]);
const isWorkspaceAnchor = (anchor: string) => WORKSPACE_ANCHORS.has(anchor) || anchor.startsWith("#variation-");

/** Scroll to an element that may only appear once its panel has loaded (up to 10 seconds). */
function scrollWhenReady(anchor: string) {
  const id = anchor.slice(1);
  const reveal = () => {
    const target = document.getElementById(id);
    if (!target) return false;
    // CW-09: the Work tab folds its stages; open every fold around the section first.
    for (let fold = target.parentElement?.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
    target.scrollIntoView({ block: "start" });
    return true;
  };
  if (reveal()) return () => {};
  const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
  observer.observe(document.body, { childList: true, subtree: true });
  const timeout = window.setTimeout(() => observer.disconnect(), 10_000);
  return () => { observer.disconnect(); window.clearTimeout(timeout); };
}

const isTyping = (element: Element | null) => element instanceof HTMLElement
  && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));

/** How long after the last press or focus change the bar waits before it comes back. */
export const BAR_BACK_MS = 300;
/**
 * Hides the bar as soon as a field has focus. It comes back only once no press is under way: pressing a form's button
 * takes focus off the field first, and a bar that came back at that moment sat on top of the button, so the press did
 * nothing at all.
 */
export function watchTyping(page: Document, setTyping: (typing: boolean) => void) {
  let pending: ReturnType<typeof setTimeout> | undefined;
  // Each finger (or the mouse) that is down now: lifting one doesn't end another's press.
  const down = new Set<number>();
  const settle = () => {
    clearTimeout(pending);
    if (isTyping(page.activeElement)) setTyping(true);
    else if (down.size === 0) pending = setTimeout(() => setTyping(isTyping(page.activeElement)), BAR_BACK_MS);
  };
  const press = (event: Event) => {
    const { pointerId, isPrimary } = event as PointerEvent;
    // A first finger means nothing else is down, so a lift the page never heard can't keep the bar away.
    if (isPrimary) down.clear();
    down.add(pointerId);
    clearTimeout(pending);
  };
  const release = (event: Event) => { down.delete((event as PointerEvent).pointerId); settle(); };
  const events = [["focusin", settle], ["focusout", settle], ["pointerdown", press], ["pointerup", release], ["pointercancel", release]] as const;
  // Heard on the way down, so a control that stops its own events can't leave the bar stuck.
  events.forEach(([name, heard]) => page.addEventListener(name, heard, true));
  return () => { clearTimeout(pending); events.forEach(([name, heard]) => page.removeEventListener(name, heard, true)); };
}

/** The saved site-work state of a live job (null while it loads, or for any other job). CW-10's progress bar reads it too. */
export function useLiveWork(jobId: string, live: boolean) {
  const [work, setWork] = useState<NextStepInput["work"]>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/work-state`, { cache: "no-store", signal });
      if (!response.ok) throw new Error("WORK_STATE_UNAVAILABLE");
      const saved = jobWorkStateReadV1.parse(await response.json());
      if (saved.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      const view = workStateView(saved);
      if (!signal.aborted) setWork({ finished: view.finishedMarkerId !== null, locked: view.locked, closed: view.closedEventId !== null });
    } catch { if (!signal.aborted) setWork(null); }
  }, [jobId]);
  useEffect(() => {
    if (!live) { setWork(null); return; }
    let controller = new AbortController();
    const refresh = () => { controller.abort(); controller = new AbortController(); void read(controller.signal); };
    refresh();
    // Saving on the job (finishing on site, locking the final account) or coming back to the tab reads it again.
    const stop = onJobRefresh([jobId], refresh);
    return () => { controller.abort(); stop(); };
  }, [jobId, live, read]);
  return work;
}

/** The sticky bar: above the phone's bottom tabs, hidden while the builder is typing. */
/**
 * True when the step's section is on this screen, so only the fragment needs to change. The pathname decides, not the
 * tab the frame highlights: the Finish and bill walk sits under the Work tab but does not mount Work's sections.
 */
export function onStepScreen(pathname: string, jobId: string, tab: NextStep["tab"]) {
  return pathname.replace(/\/+$/u, "") === `/jobs/${jobId}/${tab}`;
}
export function NextStepBar({ jobId, status, summary, facts, planned }: Omit<NextStepInput, "work"> & { /** The tab the frame highlights. */ tab: string }) {
  const router = useRouter();
  const work = useLiveWork(jobId, status === "live");
  const [typing, setTyping] = useState(false);
  // CW-28: on the Finish and bill walk itself, a bar pointing at the walk has nowhere new to go.
  const [onWalk, setOnWalk] = useState(false);
  useEffect(() => { setOnWalk(window.location.pathname.endsWith("/finish")); }, []);
  const step = nextStep({ jobId, status, summary, facts, work, planned });
  useEffect(() => watchTyping(document, setTyping), []);
  // Arriving from the other tab: scroll to a section the workspace doesn't handle itself, once it has loaded.
  useEffect(() => {
    const anchor = window.location.hash;
    if (anchor.length > 1 && !isWorkspaceAnchor(anchor)) return scrollWhenReady(anchor);
  }, []);
  if (!step || (step.tab === "finish" && onWalk)) return null;
  const href = `/jobs/${jobId}/${step.tab}${step.anchor}`;
  const go = () => {
    if (!onStepScreen(window.location.pathname, jobId, step.tab)) { router.push(href); return; }
    if (window.location.hash === step.anchor || !isWorkspaceAnchor(step.anchor)) {
      history.replaceState(null, "", href);
      scrollWhenReady(step.anchor);
      return;
    }
    // The workspace listens for the hash and opens and scrolls to its own section.
    window.location.hash = step.anchor;
  };
  return <>
    <div className="next-step-spacer" aria-hidden="true"/>
    <nav className="next-step-bar" aria-label="Next step" hidden={typing} data-testid="next-step-bar">
      <a className="btn primary" href={href} onClick={event => { event.preventDefault(); go(); }}>{step.label} →</a>
    </nav>
  </>;
}
