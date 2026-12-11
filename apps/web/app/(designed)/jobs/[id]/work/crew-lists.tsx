"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Note, Tag, shortDate } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { PLAN_SAVED_EVENT } from "./work-plan";

// V2-E8: the crew-lists route's JSON, as this card reads it. Client code keeps server packages out.
type State = "sent" | "ready" | "brief_out_of_date" | "no_practice_address";
type Crew = { crewId: string; displayName: string; taskCount: number; state: State; sentAt: string | null };
type View = { version: "v2-crew-day-lists.v1"; jobId: string; workday: string; calendar: "known" | "unknown"; due: boolean; crews: Crew[] };

const text = (value: unknown): value is string => typeof value === "string";
const states = new Set<unknown>(["sent", "ready", "brief_out_of_date", "no_practice_address"]);

/** Only a versioned reply for the job asked about is shown. */
export function isCrewListView(value: unknown, jobId: string): value is View {
  const view = value as View | null;
  return view?.version === "v2-crew-day-lists.v1" && view.jobId === jobId && text(view.workday)
    && (view.calendar === "known" || view.calendar === "unknown") && typeof view.due === "boolean" && Array.isArray(view.crews)
    && view.crews.every(crew => crew && text(crew.crewId) && text(crew.displayName) && Number.isInteger(crew.taskCount)
      && states.has(crew.state) && (crew.sentAt === null || text(crew.sentAt)));
}

const STATE: Record<State, readonly [string, string]> = {
  sent: ["green", "Sent"], ready: ["blue", "Goes at 6pm"], brief_out_of_date: ["amber", "Brief out of date"],
  no_practice_address: ["amber", "No practice address"],
};
const MESSAGES: Record<string, string> = {
  CREW_LIST_TOO_EARLY: "Crew lists go from 6pm. Nothing was sent.",
  CREW_LIST_WORKDAY_UNKNOWN: "Tomorrow's date isn't known, so no list was sent.",
};

/** Lists go to the practice catcher only, once per crew per day. A brief out of date holds that crew's list. */
export function CrewLists({ jobId }: { jobId: string }) {
  const path = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/crew-lists`;
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reads = useRef(0);

  const refresh = useCallback(() => {
    const read = ++reads.current;
    void fetch(path, { cache: "no-store" }).then(async response => {
      const body: unknown = response.ok ? await response.json() : null;
      if (read !== reads.current) return;
      if (isCrewListView(body, jobId)) setView(body);
      else setProblem("Crew lists could not open. Nothing was sent.");
    }).catch(() => { if (read === reads.current) setProblem("Crew lists could not open. Nothing was sent."); });
  }, [jobId, path]);

  useEffect(() => { refresh(); return () => { reads.current++; }; }, [refresh]);
  useEffect(() => {
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
      if (id === jobId) refresh();
    };
    const names = [PLAN_SAVED_EVENT, JOB_SAVED_EVENT];
    names.forEach(name => window.addEventListener(name, changed));
    return () => names.forEach(name => window.removeEventListener(name, changed));
  }, [jobId, refresh]);

  async function send() {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(path, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: "v2-crew-day-lists-send.v1" }) });
      const body: unknown = await response.json().catch(() => null);
      if (response.ok && isCrewListView(body, jobId)) { setView(body); setProblem(null); }
      else setProblem(MESSAGES[(body as { code?: string } | null)?.code ?? ""] ?? "Crew lists could not be sent. Try again: none goes twice.");
    } catch {
      setProblem("Crew lists could not be sent. Try again: none goes twice.");
    } finally {
      setBusy(false);
      refresh();
    }
  }

  if (!view && !problem) return null;
  const waiting = view?.crews.some(crew => crew.state === "ready") ?? false;
  const sub = view ? `For ${shortDate(view.workday) || view.workday} · sent to the practice inbox only` : undefined;
  return <Card title="Crew lists" {...sub !== undefined && { sub }} id="crew-lists">
    <div className="card-body" data-testid="crew-lists">
      {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
      {view && view.crews.length === 0 && <p>No crew has a briefed task tomorrow. Assign crew and make their briefs first.</p>}
      {view && view.crews.length > 0 && <ul className="list">
        {view.crews.map(crew => <li key={crew.crewId} data-testid="crew-list-row">
          <div><strong>{crew.displayName}</strong> <Tag tone={STATE[crew.state][0]}>{crew.state === "ready" && view.due ? "Ready to send" : STATE[crew.state][1]}</Tag></div>
          <p>{crew.taskCount === 1 ? "1 task" : `${crew.taskCount} tasks`}{crew.state === "brief_out_of_date" ? ": make the brief again to send it." : ""}</p>
        </li>)}
      </ul>}
      {view && waiting && <div className="form-actions">
        <button type="button" className="btn small primary" disabled={busy || !view.due} onClick={() => void send()}>
          {view.due ? "Send crew lists now" : "Sends from 6pm"}</button>
      </div>}
    </div>
  </Card>;
}
