"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ScopeProgressView } from "../api/jobs/[id]/handover/scope-progress/route";

type WorkItem = ScopeProgressView["items"][number];
const touchTarget = { minHeight: 44 };

export function HandoverScopeProgress({ jobId, refreshRelease }: { jobId: string; refreshRelease: () => Promise<void> }) {
  const jobPath = `/jobs/${encodeURIComponent(jobId)}`;
  const endpoint = `/api${jobPath}/handover/scope-progress`;
  const [view, setView] = useState<ScopeProgressView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const pending = useRef<{ scopeItemId: string; expectedRevision: number; commandId: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(endpoint, { cache: "no-store", signal: signal ?? null });
    if (!response.ok) throw new Error("Site work unavailable");
    const next = await response.json() as ScopeProgressView;
    if (!signal?.aborted) setView(next);
  }, [endpoint]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setNotice("Site work could not load. Refresh the page to try again.");
    });
    return () => controller.abort();
  }, [load]);

  async function markDone({ scopeItemId, revision }: WorkItem) {
    if (pending.current?.scopeItemId !== scopeItemId || pending.current.expectedRevision !== revision) {
      pending.current = { scopeItemId, expectedRevision: revision, commandId: crypto.randomUUID() };
    }
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-scope-progress-command.v1", ...pending.current }) });
      if (response.status >= 500) throw new Error("Result unknown");
      pending.current = null;
      if (!response.ok) setNotice(response.status === 409 ? "This item could not be marked done. Check its current status." : "This item could not be marked done.");
      await Promise.all([load(), refreshRelease()]);
    } catch {
      setNotice(pending.current ? "Could not confirm the update. Try again to check it." : "Site work could not refresh. Reload the page for the latest status.");
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="Site work" className="form">
    {notice && <p role="alert">{notice}</p>}
    {!view && !notice && <p role="status">Loading site work…</p>}
    {view && !view.canRecord && <p>Start the job in Work to record site progress.</p>}
    {view?.items.length === 0 && <p>No scope items are available to mark done.</p>}
    {view && view.items.length > 0 && <ul className="form">{view.items.map(item => <li key={item.scopeItemId}>
      <div className="form-actions" style={{ flexWrap: "wrap", justifyContent: "space-between", alignItems: "center" }}>
        <span>{item.description}</span>
        {item.stage === "complete" ? <span>Done</span> : item.proofRequired ?
          <Link className="btn" style={touchTarget} href={`${jobPath}/work#work-proof`} prefetch={false}>Open proof of the work</Link> :
          <button type="button" className="btn" style={touchTarget} disabled={busy || !view.canRecord} aria-label={`Mark done: ${item.description}`}
            onClick={() => void markDone(item)}>Mark done</button>}
      </div>
    </li>)}</ul>}
  </section>;
}
