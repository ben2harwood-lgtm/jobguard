"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Note, Tag, onTabReturn, shortDate } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { PLAN_SAVED_EVENT } from "./work-plan";

// V2-E4: the afternoon-check route's JSON, as this card reads it. Client code keeps server packages out.
type Swap = { withScopeItemId: string; withTaskKey: string; withTitle: string; fromDate: string; toDate: string; planVersion: number };
type Row = { scopeItemId: string; taskKey: string; title: string; state: "ready" | "blocked" | "waiting" | "done"; reasons: string[]; swap?: Swap;
  /** The quote's room for this task, when the quote is laid out in rooms. */
  room?: string;
  /** V2-E5: whether this task's crew is booked on another of the firm's jobs that day. Never which job. */
  crewClash: "clash" | "no clash" | "unknown" };
export type CheckView = { version: "v2-afternoon-check.v1"; jobId: string; planVersion: number; planMade: boolean; quoteRevisionId: string | null;
  workday: string; calendar: "known" | "unknown"; calendarName: string | null; tasks: Row[] };

const text = (value: unknown) => typeof value === "string";
const states = new Set(["ready", "blocked", "waiting", "done"]);
// H1 CL-08: "unknown" when another job that books this crew couldn't be read.
const CREW_CLASH = new Set(["clash", "no clash", "unknown"]);
export const crewClashTag = (clash: Row["crewClash"]): readonly [string, string] => clash === "clash" ? ["red", "Crew clash"]
  : clash === "unknown" ? ["amber", "Clash check unavailable"] : ["", "No crew clash"];
/** Only a reply of the versioned shape, for the job asked about, is shown. */
export function isCheckView(value: unknown, jobId: string): value is CheckView {
  const view = value as CheckView | null;
  return view?.version === "v2-afternoon-check.v1" && view.jobId === jobId && typeof view.planVersion === "number"
    && (view.quoteRevisionId === null || text(view.quoteRevisionId)) && text(view.workday) && (view.calendar === "known" || view.calendar === "unknown") && Array.isArray(view.tasks)
    && view.tasks.every(row => row && text(row.scopeItemId) && text(row.taskKey) && text(row.title) && states.has(row.state)
      && (row.room === undefined || text(row.room))
      && Array.isArray(row.reasons) && row.reasons.every(text) && CREW_CLASH.has(row.crewClash)
      && (row.swap === undefined || (text(row.swap.withScopeItemId) && text(row.swap.withTaskKey) && text(row.swap.withTitle) && text(row.swap.fromDate) && text(row.swap.toDate))));
}

// V2-E6: what the swap told, as the swap-tell route returns it (ids and counts only).
type Told = { workday: string; outcome: { briefs: unknown[]; briefsLeft: number; access: { asked: boolean; notAsked?: unknown } } };
export function isTold(value: unknown): value is Told {
  const body = value as Told | null;
  return typeof body?.workday === "string" && Array.isArray(body.outcome?.briefs) && typeof body.outcome.briefsLeft === "number"
    && typeof body.outcome.access?.asked === "boolean";
}
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
/** The customer's reply link, as the route returns it on the first apply (a replay has none: only its hash is stored). */
export function toldLink(value: unknown) {
  const path = (value as { replyPath?: unknown } | null)?.replyPath;
  return typeof path === "string" && /^\/reply\/[A-Za-z0-9_-]{16,}$/.test(path) ? path : null;
}
export function toldText({ workday, outcome }: Told) {
  const { briefs, briefsLeft, access } = outcome;
  return ["Swapped.",
    briefs.length ? `${plural(briefs.length, "crew brief")} updated.` : briefsLeft ? "" : "No crew brief needed updating.",
    briefsLeft ? `${plural(briefsLeft, "trade")} still need${briefsLeft === 1 ? "s" : ""} a brief made.` : "",
    access.asked ? `The customer was asked how to get in on ${day(workday)} (practice catcher only).`
      // CW-46 run area: the pilot applies the swap but tells nobody, so the builder is told plainly to do it.
      : access.notAsked === "sending_off" ? `Sending is switched off in the pilot for now, so nobody has been told. Tell your crew and the customer yourself. Access for ${day(workday)} is listed as an open question.`
      : `The customer has no practice email, so access for ${day(workday)} is listed as an open question for you to chase.`,
  ].filter(Boolean).join(" ");
}

/** CW-06: a job with no quote to plan from answers 404 QUOTE_REVISION_NOT_FOUND; that is an empty state, not a failure. */
export function noQuoteToPlan(status: number, body: unknown): boolean {
  return status === 404 && (body as { code?: unknown } | null)?.code === "QUOTE_REVISION_NOT_FOUND";
}
export const PLAN_FIRST = "Plan the work first. Once the job has a plan, tomorrow\u2019s tasks and crew lists show here.";

const BADGE = { ready: ["green", "Ready"], blocked: ["amber", "Blocked"], waiting: ["blue", "Waiting"], done: ["", "Done"] } as const;
const day = (value: string) => shortDate(value) || value;

/** The check never changes the plan by itself: only a tap on Swap does, through the plan's own edit. */
/**
 * QJ-04: what the card does when the page says something changed. `own` is true while the card announces its own swap,
 * so it reads the check once afterwards rather than once per event it sends.
 */
export function changedListener(jobId: string, own: { current: boolean }, refresh: () => void) {
  return (event: Event) => {
    const detail: unknown = (event as CustomEvent).detail;
    const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
    if (id === jobId && !own.current) refresh();
  };
}

/** QJ-04: tell the plan card, the crew briefs and the replies card about a swap, without this card hearing itself. */
export function announceSwap(jobId: string, own: { current: boolean }, target: EventTarget = window) {
  own.current = true;
  try {
    for (const name of [PLAN_SAVED_EVENT, JOB_SAVED_EVENT]) target.dispatchEvent(new CustomEvent(name, { detail: { jobId } }));
  } finally { own.current = false; }
}

export function AfternoonCheck({ jobId }: { jobId: string }) {
  const [view, setView] = useState<CheckView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [planFirst, setPlanFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [told, setTold] = useState<{ text: string; link: string | null } | null>(null);
  const reads = useRef(0);
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  // QJ-04: true while this card announces its own swap, so it reads the check once afterwards rather than once per event.
  const announcing = useRef(false);
  const path = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/afternoon-check`;
  const tellPath = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/swap-tell`;

  const refresh = useCallback(() => {
    const read = ++reads.current;
    void fetch(path, { cache: "no-store" }).then(async response => {
      const body: unknown = await response.json().catch(() => null);
      if (read !== reads.current) return;
      if (response.ok && isCheckView(body, jobId)) { setView(body); setProblem(null); setPlanFirst(false); }
      else if (noQuoteToPlan(response.status, body)) { setView(null); setProblem(null); setPlanFirst(true); }
      else failed();
    }).catch(() => { if (read === reads.current) failed(); });
    // A result that could not be re-checked is no longer shown: a stale Ready or No crew clash would mislead.
    function failed() { setView(null); setPlanFirst(false); setProblem("Tomorrow's check could not open. Nothing was changed. Reload the page to try again."); }
  }, [jobId, path]);

  useEffect(() => { refresh(); return () => { reads.current++; }; }, [refresh]);
  // Another job's plan (in another tab) can book or free this crew, and nothing on this page hears about it.
  useEffect(() => onTabReturn(refresh), [refresh]);
  // A plan edit, quote save or lifecycle change elsewhere on the page changes what tomorrow looks like.
  useEffect(() => {
    const changed = changedListener(jobId, announcing, refresh);
    const names = [PLAN_SAVED_EVENT, JOB_SAVED_EVENT, "job-lifecycle-changed"];
    names.forEach(name => window.addEventListener(name, changed));
    return () => names.forEach(name => window.removeEventListener(name, changed));
  }, [jobId, refresh]);

  async function swap(row: Row) {
    if (!row.swap || !view?.quoteRevisionId || busy) return;
    setBusy(true);
    setTold(null);
    // One command id per proposal: a retry after a lost reply gets the first outcome, never a second question.
    const key = `${row.scopeItemId}/${row.taskKey}/${view.quoteRevisionId}/${row.swap.planVersion}`;
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    try {
      const response = await fetch(tellPath, { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ version: "v2-swap-tell.v1", commandId: pending.current.commandId, scopeItemId: row.scopeItemId,
          taskKey: row.taskKey, withScopeItemId: row.swap.withScopeItemId, withTaskKey: row.swap.withTaskKey,
          quoteRevisionId: view.quoteRevisionId, planVersion: row.swap.planVersion }) });
      if (response.ok) {
        pending.current = null;
        setProblem(null);
        const body: unknown = await response.json().catch(() => null);
        setTold({ text: isTold(body) ? toldText(body) : "Swapped.", link: toldLink(body) });
        // The plan card and the crew briefs reread the plan, the replies card rereads its questions; this card rereads the check.
        announceSwap(jobId, announcing);
      } else {
        // A refusal is final for this command; a server failure keeps it so the retry is the same command.
        if (response.status < 500) pending.current = null;
        setProblem(response.status === 409 ? "The plan changed since this check. Nothing was moved; the check has been read again."
          : "The swap could not be saved. Nothing was moved. Try the swap again.");
      }
    } catch {
      setProblem("The swap could not be saved. Nothing was moved. Try the swap again.");
    } finally {
      setBusy(false);
      refresh();
    }
  }

  if (!view && !problem && !planFirst) return null;
  const sub = view ? `${day(view.workday)} · ${view.calendar === "known" ? view.calendarName ?? "" : "Workday calendar unknown"}` : undefined;
  return <Card title="Tomorrow" {...sub !== undefined && { sub }} id="afternoon-check">
    <div className="card-body" data-testid="afternoon-check">
      {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
      {told && <div role="status" data-testid="swap-told"><Note>{told.text}</Note>
        {told.link && <p>Practice only: <a href={told.link} target="_blank" rel="noreferrer" data-testid="swap-told-link">open the
          customer&apos;s reply page</a>.</p>}</div>}
      {planFirst && <p data-testid="afternoon-check-plan-first">{PLAN_FIRST}</p>}
      {view && !view.planMade && <p>Make the plan first, then tomorrow&apos;s tasks show here.</p>}
      {view?.planMade && view.tasks.length === 0 && <p>No tasks are planned for {day(view.workday)}.</p>}
      {view && view.tasks.length > 0 && <ul className="list">
        {view.tasks.map(row => {
          const [tone, label] = BADGE[row.state];
          return <li key={`${row.scopeItemId}/${row.taskKey}`} data-testid="afternoon-check-task">
            <div>{row.room && <span data-testid="afternoon-check-room">{row.room}: </span>}<strong>{row.title}</strong>{" "}
              <Tag tone={tone}>{label}</Tag>{" "}
              <Tag tone={crewClashTag(row.crewClash)[0]}>{crewClashTag(row.crewClash)[1]}</Tag></div>
            {row.reasons.length > 0 && <ul>{row.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
            {row.swap && <div className="form-actions">
              <p>Proposed: not changed until you tap Swap. Bring forward {row.swap.withTitle} from {day(row.swap.fromDate)},
                and move this task to {day(row.swap.fromDate)}.</p>
              <button type="button" className="btn small" disabled={busy} onClick={() => void swap(row)}
                aria-label={`Swap ${row.title} with the task planned for ${day(row.swap.fromDate)}`}>Swap</button>
            </div>}
          </li>;
        })}
      </ul>}
    </div>
  </Card>;
}
