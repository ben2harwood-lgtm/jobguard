"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, Note, Tag } from "../../../designed-ui";
import { JOB_SAVED_EVENT } from "../../../../ui/job-page-fetch";

// The site-progress route's JSON, as this card reads it. Client code keeps server packages out.
type Item = { scopeItemId: string; description: string; stage: "not_started" | "in_progress" | "complete";
  revision: number; proofItem: boolean };
export type SiteProgressView = { jobId: string; live: boolean; items: Item[]; allComplete: boolean };

const stageLabels: Record<Item["stage"], string> = { not_started: "Not started", in_progress: "In progress", complete: "Done" };

export function doneCount(view: SiteProgressView) {
  return view.items.filter(item => item.stage === "complete").length;
}

/** V2-C5 (H1 B8): the builder marks each scope item's site work done; the handover needs all of it done. */
export function SiteProgress({ jobId }: { jobId: string }) {
  const path = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/site-progress`;
  const [view, setView] = useState<SiteProgressView | null | undefined>(undefined);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const reads = useRef(0);

  const refresh = useCallback(() => {
    const read = ++reads.current;
    fetch(path, { cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error();
      const next = await response.json() as SiteProgressView;
      if (read === reads.current) setView(next);
    }).catch(() => {
      if (read === reads.current) { setView(null); setProblem("Site work could not load. Your job is unchanged."); }
    });
  }, [path]);

  useEffect(() => {
    refresh();
    return () => { reads.current++; };
  }, [refresh]);

  useEffect(() => {
    const changed = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const id = typeof detail === "string" ? detail : (detail as { jobId?: unknown } | null)?.jobId;
      if (id === jobId) refresh();
    };
    const names = [JOB_SAVED_EVENT, "job-lifecycle-changed"];
    names.forEach(name => window.addEventListener(name, changed));
    return () => names.forEach(name => window.removeEventListener(name, changed));
  }, [jobId, refresh]);

  async function markDone(item: Item) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch(path, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-site-progress-command.v1", scopeItemId: item.scopeItemId, expectedRevision: item.revision }) });
      if (!response.ok) {
        const code = (await response.json().catch(() => null) as { code?: string } | null)?.code;
        setProblem(code === "SITE_PROGRESS_REVISION_CONFLICT" ? "This work changed since you opened it. It was not marked done. Check it and try again."
          : "This work could not be marked done. Try again.");
        refresh();
        return;
      }
      reads.current++;
      setView(await response.json() as SiteProgressView);
      window.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId }));
    } catch {
      setProblem("This work could not be marked done. Try again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (!view?.live || !view.items.length) return problem ? <Card title="Site work" id="site-progress">
    <div className="card-body" role="alert"><Note tone="warning">{problem}</Note></div></Card> : null;
  return <Card title="Site work" id="site-progress">
    {problem && <div className="card-body" role="alert"><Note tone="warning">{problem}</Note></div>}
    <div className="card-body" role="status"><Note>
      <strong>{view.allComplete ? "All site work done" : `${doneCount(view)} of ${view.items.length} done`}</strong>
      {!view.allComplete && " · The handover can go once every item is done."}
    </Note></div>
    {view.items.map(item => <article className="card-body" key={item.scopeItemId}>
      <h3>{item.description}</h3>
      <div className="job-caption"><Tag tone={item.stage === "complete" ? "green" : "amber"}>{stageLabels[item.stage]}</Tag></div>
      {item.stage !== "complete" && (item.proofItem
        ? <p>This one is done with its proof photo, in Proof of the work.</p>
        : <div className="form-actions"><button type="button" className="btn small" disabled={busy} style={{ minHeight: 44 }}
            aria-label={`Mark done: ${item.description}`} onClick={() => void markDone(item)}>Mark done</button></div>)}
    </article>)}
  </Card>;
}
