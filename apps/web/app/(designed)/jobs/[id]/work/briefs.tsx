"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CrewBrief, CrewBriefCommand } from "./brief-types";
import { Card, Empty, Note, Tag } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";
import { PLAN_SAVED_EVENT, taskTime } from "./work-plan";

type Brief = CrewBrief & { current?: boolean };
type View = { trades: string[]; briefs: Brief[]; code?: "QUOTE_REVISION_NOT_FOUND" | "WORK_PLAN_NOT_MADE" | "QUOTE_NOT_ACCEPTED" | "JOB_CLOSED" | "PILOT_OFF" };
async function read<T>(path: string, command?: CrewBriefCommand): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...(command ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.code);
  return data;
}

const ACCESS_EXAMPLE = "Weekdays 08:30 to 16:00";
/** V2-E8: a brief was saved on this job (detail: { jobId }), so cards built from the briefs read again. */
export const BRIEF_SAVED_EVENT = "v2-brief-saved";

function TradeBrief({ path, trade, brief, planned, saved }: {
  path: string; trade: string; brief: Brief | undefined; planned: boolean; saved: (brief: Brief) => void;
}) {
  const [accessWindow, setAccessWindow] = useState(brief?.content?.accessWindow ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [stale, setStale] = useState(false);
  const inFlight = useRef(false);
  // Same payload after an uncertain response keeps its replay identity, like the plan editor.
  const editReplay = useRef<{ payload: string; command: CrewBriefCommand } | null>(null);
  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setProblem(""); setNotice("");
    const input = { version: "v2-crew-brief-command.v1" as const, trade, expectedVersion: brief?.version ?? 0,
      accessWindow: accessWindow.trim(), photoIds: brief?.content?.photos.map(photo => photo.evidenceId) ?? [] };
    const payload = JSON.stringify(input);
    if (editReplay.current?.payload !== payload) editReplay.current = { payload,
      command: { ...input, commandId: crypto.randomUUID() } };
    try {
      const result = await read<Brief>(path, editReplay.current.command);
      editReplay.current = null; saved(result);
      setNotice(brief?.version === result.version ? "Brief unchanged. Nothing was sent." : "Brief saved. Nothing was sent.");
    } catch (error) {
      const conflict = error instanceof Error && /CREW_BRIEF_(VERSION|COMMAND)_CONFLICT/u.test(error.message);
      // D4 (#1139) takes the access window only as days and times; the rest of the command is built here.
      const invalid = error instanceof Error && error.message === "CREW_BRIEF_INVALID_COMMAND";
      const unaccepted = error instanceof Error && error.message === "CREW_BRIEF_ACCEPTED_PLAN_REQUIRED";
      setStale(conflict);
      setProblem(conflict ? "The brief changed since you opened it. Reload before making another version."
        : unaccepted ? "This job can't be briefed now. Briefs need an accepted quote and an open job. The job is unchanged."
        : invalid ? `Write the access window as days and times, for example "${ACCESS_EXAMPLE}".`
        : "Could not confirm the save. Try the same action again.");
    } finally { inFlight.current = false; setBusy(false); }
  }
  async function download() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setProblem("");
    try {
      const response = await fetch(`${path}?${new URLSearchParams({ trade, export: "internal" })}`, { cache: "no-store" });
      if (!response.ok) throw new Error("EXPORT_UNAVAILABLE");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url; link.download = "crew-brief-internal.json"; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { setProblem("The internal copy could not download. Try again."); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const content = brief?.content;
  return <article aria-label={`${trade} brief`} className="card">
    <div className="card-head"><h3>{trade}</h3><Tag>{brief ? `Version ${brief.version}` : "No brief yet"}</Tag></div>
    {!planned && <p className="card-body">No longer in the plan</p>}
    {brief?.regenerationRequired && <div className="card-body"><Note tone="warning">Make again · This brief was made under older brief rules{planned ? ". Make a new version before using it." : "."}</Note></div>}
    {brief?.current === false && !brief.regenerationRequired && planned && <div className="card-body"><Note tone="warning">Out of date · The plan changed. Make a new version before using this brief.</Note></div>}
    {content && <div className="card-body form">
      <p><strong>Access</strong> · {content.accessWindow}</p>
      <ol>{content.tasks.map(task => <li key={`${task.scopeItemId}/${task.taskKey}`}>
        <h4>{task.title}</h4>
        {/* D4 (#1139): a brief carries no quote wording, only a quantity in an allowed unit. */}
        {task.scope.quantity !== null && <p><strong>Quantity</strong> · {task.scope.quantity} {task.scope.unit ?? ""}</p>}
        <p><strong>Duration</strong> · {taskTime(task.durationMinutes)}</p>
        <p><strong>When</strong> · {task.visit ?? "To be agreed"}{task.owner && ` · ${task.owner}`}</p>
        <p><strong>Proof needed</strong> · {task.proofNeeded.join("; ") || "None recorded"}</p>
      </li>)}</ol>
      <p>Photos: {content.photos.length} attached</p>
      <p><strong>Proof needed</strong> · {content.proofNeeded.join("; ") || "None recorded"}</p>
    </div>}
    <div className="card-body form">
      {planned && <form className="form" onSubmit={event => void generate(event)}>
        <label>Access window<input required maxLength={200} value={accessWindow} disabled={busy || stale}
          placeholder={ACCESS_EXAMPLE} onChange={event => setAccessWindow(event.target.value)}/></label>
        <div><button type="submit" className="btn primary" disabled={busy || stale || !accessWindow.trim()}>
          {busy ? "Working…" : brief ? "Make a new version" : "Make brief"}</button></div>
      </form>}
      {/* D4 (#1139) refuses to export an out-of-date brief, so the copy is offered only for a current one. */}
      {brief?.content && brief.current !== false && <div><button type="button" className="btn" disabled={busy} onClick={() => void download()}>Internal copy</button></div>}
      {notice && <p role="status">{notice}</p>}
      {problem && <div role="alert"><Note tone="warning">{problem}</Note></div>}
      {stale && <div><button type="button" className="btn" onClick={() => window.location.reload()}>Reload briefs</button></div>}
    </div>
  </article>;
}

// A refresh that started before a brief was saved can land after it. Keep the higher version of each trade's
// brief, so the delayed response never puts an older brief back on screen.
export function keepNewer(previous: View | undefined, next: View): View {
  if (!previous) return next;
  return { ...next, briefs: next.briefs.map(brief => {
    const shown = previous.briefs.find(row => row.trade === brief.trade);
    return shown && shown.version > brief.version ? shown : brief;
  }).concat(previous.briefs.filter(row => !next.briefs.some(brief => brief.trade === row.trade))) };
}

// Every read takes a ticket; only the newest read may land, so a slower earlier one (with an old trade list or an
// old current flag on the same brief version) is dropped.
export function readSequence() {
  let latest = 0;
  return () => { const ticket = ++latest; return () => ticket === latest; };
}

export function Briefs({ jobId }: { jobId: string }) {
  const path = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/crew-briefs`;
  const [view, setView] = useState<View>();
  const [problem, setProblem] = useState(false);
  const [reload, setReload] = useState(0);
  const [ticket] = useState(readSequence);
  useEffect(() => {
    let current = true;
    const newest = ticket();
    setView(undefined); setProblem(false);
    read<View>(path).then(data => { if (current && newest()) setView(data); }).catch(() => { if (current && newest()) setProblem(true); });
    return () => { current = false; };
  }, [path, reload, ticket]);
  // A plan edit, quote save or lifecycle change on this page can add, drop or outdate a trade's brief.
  // Reread in place, keeping the cards (and any half-filled form) mounted.
  useEffect(() => {
    let current = true;
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
      if (id !== jobId) return;
      const newest = ticket();
      read<View>(path).then(data => { if (current && newest()) { setView(previous => keepNewer(previous, data)); setProblem(false); } })
        .catch(() => { if (current && newest()) setProblem(true); });
    };
    const names = [PLAN_SAVED_EVENT, JOB_SAVED_EVENT, "job-lifecycle-changed"];
    names.forEach(name => window.addEventListener(name, changed));
    return () => { current = false; names.forEach(name => window.removeEventListener(name, changed)); };
  }, [jobId, path, ticket]);
  const trades = [...new Set([...(view?.trades ?? []), ...(view?.briefs.map(brief => brief.trade) ?? [])])];
  return <section aria-label="Crew briefs" id="work-briefs">
    <Card title="Briefs" sub="One brief per trade" action={<Tag tone="blue">Internal · Unsent</Tag>}>
      {problem ? <div className="card-body" role="alert"><Note tone="warning"><strong>Briefs could not open.</strong> The job is unchanged.</Note>
        <button type="button" className="btn" onClick={() => setReload(value => value + 1)}>Try again</button></div>
        : !view ? <p className="card-body" role="status">Loading briefs…</p>
        : view.code === "PILOT_OFF" ? <Empty title="Not switched on yet" text="Crew briefs come to the pilot with the crew pages."/>
        : !trades.length ? <Empty title="No briefs yet" text={view.code === "QUOTE_REVISION_NOT_FOUND"
          ? "Accept a quote to plan the work first" : view.code === "WORK_PLAN_NOT_MADE"
          ? "Make the plan first." : view.code === "QUOTE_NOT_ACCEPTED"
          ? "Accept the quote before making crew briefs." : view.code === "JOB_CLOSED"
          ? "This job is closed, so no crew can be briefed." : "Assign a planned task to a trade first."}/>
        : <div className="card-body form">{view.code === "JOB_CLOSED" && <Note>This job is closed. Its briefs are kept, but no new version can be made.</Note>}{trades.map(trade => <TradeBrief key={`${jobId}/${trade}`} path={path} trade={trade}
          planned={view.trades.includes(trade)} brief={view.briefs.find(brief => brief.trade === trade)}
          saved={brief => { setView(previous => previous && { ...previous,
            briefs: [...previous.briefs.filter(row => row.trade !== trade), brief] });
            window.dispatchEvent(new CustomEvent(BRIEF_SAVED_EVENT, { detail: { jobId } })); }}/>)}</div>}
    </Card>
  </section>;
}
