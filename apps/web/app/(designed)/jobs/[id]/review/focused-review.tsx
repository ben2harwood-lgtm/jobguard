"use client";

// V2-SQ-N: one simple path from words to an itemised quote. Only the job title, the review (rows by room,
// prices, questions, add/remove/merge, save) and a running total. No materials, orders, receipts, fees,
// proof or practice tools: those stay on the full job's Work page.
// Route: /api/jobs/[id]/proposal (read), then the review component's own saves.
import { useCallback, useEffect, useState } from "react";
import { captureWorkspaceResponseV1, type CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";
import { Card, Empty, Legacy, Screen, Shell, type Workspace } from "../../../designed-ui";
import { ReviewProposal } from "../../../../ui/review-proposal";
import { draftTotal, reviewRows } from "../../../../ui/draft-rooms";
import { pounds } from "../../../../ui/review-pricing";

export function DesignedReview({ jobId }: { jobId: string }) {
  return <Screen title="Check your quote" active="jobs">{workspace => <FocusedReview key={`${workspace.tenantId}:${jobId}`} workspace={workspace} jobId={jobId}/>}</Screen>;
}

/** "Total so far £x" and how many rows still need a price, for the rows that still count. */
export function totalSummary(capture: CaptureWorkspaceResponse) {
  const total = draftTotal(reviewRows(capture));
  return { total: `Total so far ${pounds(total.pence)}`, needed: total.unpriced === 0 ? "Every row has a price" : `${total.unpriced} ${total.unpriced === 1 ? "row needs" : "rows need"} a price`, rows: total.counted };
}

/** The review component's own live total ("Total so far £x · complete" or "· incomplete: N rows need a price"), split
 * the way this screen shows it. It follows every edit before a save. Null when the text is not that label. */
export function summaryFromLabel(label: string): { total: string; needed: string } | null {
  const match = /^(Total so far \S+) · (?:(complete)|incomplete: (\d+ rows? needs? a price))$/u.exec(label.trim());
  if (!match) return null;
  return { total: match[1]!, needed: match[2] ? "Every row has a price" : match[3]! };
}

function Summary({ summary, where }: { summary: { total: string; needed: string }; where: "top" | "bottom" }) {
  return <p className="focused-review-total" data-testid={`focused-review-total-${where}`} aria-live={where === "top" ? "polite" : undefined}
    style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "4px 12px", margin: "8px 0", fontWeight: 600 }}>
    <span>{summary.total}</span><span>{summary.needed}</span>
  </p>;
}

export function FocusedReview({ workspace, jobId }: { workspace: Workspace | null; jobId: string }) {
  const [capture, setCapture] = useState<CaptureWorkspaceResponse | null>(null);
  const [failed, setFailed] = useState<"forbidden" | "missing" | "unavailable" | null>(null);
  // The component keeps unsaved edits to itself; its running total shows them, so the two summaries follow that text.
  // Not read yet (undefined), the label's text, or null once the label is gone (the quote editor has its own totals).
  const [live, setLive] = useState<string | null | undefined>(undefined);
  const load = useCallback(async () => {
    setFailed(null);
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/proposal`, { cache: "no-store" });
      if (!response.ok) { setFailed(response.status === 404 ? "missing" : response.status === 401 || response.status === 403 ? "forbidden" : "unavailable"); return; }
      const parsed = captureWorkspaceResponseV1.parse(await response.json());
      if (parsed.jobId !== jobId) throw new Error("WRONG_JOB_RESPONSE");
      setCapture(parsed);
    } catch { setFailed("unavailable"); }
  }, [jobId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!capture || typeof document === "undefined") return;
    const root = document.querySelector(`[data-testid=focused-review][data-job-id="${CSS.escape(jobId)}"]`);
    if (!root) return;
    const read = () => setLive(root.querySelector("[data-testid=running-total]")?.textContent ?? null);
    read();
    const watch = new MutationObserver(read);
    watch.observe(root, { subtree: true, childList: true, characterData: true });
    return () => watch.disconnect();
  }, [capture, jobId]);
  const summary = !capture || live === null ? null : (live ? summaryFromLabel(live) : null) ?? totalSummary(capture);
  const full = `/jobs/${encodeURIComponent(jobId)}/work`;
  const links = <p className="focused-review-links" data-testid="focused-review-links" style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
    <a className="btn ghost" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href="#focused-review-words">See the original words</a>
    <a className="btn" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href={full}>Open the full job</a>
  </p>;
  return <Shell workspace={workspace} title={capture?.proposal.title ?? "Check your quote"} subtitle="Check each line and its price. Nothing is sent." active="jobs">
    <div data-testid="focused-review" data-job-id={jobId} style={{ maxWidth: "100%", overflowWrap: "anywhere" }}>
      {/* The Move to… sheet opens above the designed shell's phone navigation bar (z-index 100), not under it. */}
      <style>{"[data-testid=focused-review] .move-sheet{z-index:101}"}</style>
      {failed ? <Card title={failed === "forbidden" ? "You cannot open this job" : failed === "missing" ? "This job has no draft to check" : "Your draft could not load"}><div className="card-body">
        <p role="alert">{failed === "forbidden" ? "Use a job available to this practice session." : failed === "missing" ? "Open the full job to see what it has." : "Nothing changed. Try again."}</p>
        {failed === "unavailable" ? <button type="button" className="btn primary" style={{ minHeight: 44 }} onClick={() => void load()}>Try again</button> : <a className="btn" href={full}>Open the full job</a>}
      </div></Card>
      : !capture ? <Empty title="Loading your draft…" text="This takes a moment."/>
      : <>
        {summary && <Summary summary={summary} where="top"/>}
        {/* Inside Legacy, as on the Work page, so the app's own review styles (touch targets, the Move to… sheet) apply. */}
        <Legacy label="Itemised quote"><ReviewProposal key={jobId} result={capture} back={() => location.assign(full)} proofStage={null} finalAccount={null} practiceTools={null} onSnapshot={setCapture} onScope={setCapture}/></Legacy>
        {summary && <Summary summary={summary} where="bottom"/>}
        <details id="focused-review-words"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>The original words saved with this draft</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{capture.source.text}</pre></details>
        {links}
      </>}
    </div>
  </Shell>;
}
