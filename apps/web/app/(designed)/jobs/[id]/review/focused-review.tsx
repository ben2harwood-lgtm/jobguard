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

type Checks = { unchecked: number; open: number };
type Summary = { total: string; needed: string; unchecked: number; open: number; complete: boolean };

/** "Total so far £x" and how many rows still need a price, for the rows that still count. */
export function totalSummary(capture: CaptureWorkspaceResponse) {
  const total = draftTotal(reviewRows(capture));
  return { total: `Total so far ${pounds(total.pence)}`, needed: total.unpriced === 0 ? "Every row has a price" : `${total.unpriced} ${total.unpriced === 1 ? "row needs" : "rows need"} a price`, rows: total.counted };
}

/** A row Confirm scope would still refuse: not yet chosen, no description, an accepted row without a quantity or
 * unit, or a dismissed row without a reason (the review's own confirmation rules for a row). */
export function rowNeedsCheck(row: { disposition: string; description: string; quantity: string | null; unit: string | null; dismissalReason: string | null }) {
  if (row.disposition === "proposed" || !row.description.trim()) return true;
  if (row.disposition === "accepted") return !row.quantity?.trim() || !row.unit?.trim();
  return row.disposition === "dismissed" && !row.dismissalReason?.trim();
}

/** Rows still to check and questions not yet answered, from the saved draft. */
export function savedChecks(capture: CaptureWorkspaceResponse): Checks {
  if (!capture.review) return { unchecked: reviewRows(capture).length, open: capture.proposal.questions.length };
  return { unchecked: capture.review.lines.filter(rowNeedsCheck).length,
    open: capture.review.questions.filter(question => question.disposition !== "answered" || !question.answer?.trim()).length };
}

/** The same counts from the review on screen, so unsaved edits show: each row's status and fields, each empty answer. */
export function liveChecks(root: ParentNode): Checks {
  const value = (row: ParentNode, label: string) => row.querySelector<HTMLInputElement>(`input[aria-label^="${label} "]`)?.value ?? null;
  const unchecked = [...root.querySelectorAll(".review-line")].filter(row => rowNeedsCheck({
    disposition: row.querySelector(".review-line-head > strong")?.textContent?.trim() ?? "",
    description: value(row, "Description") ?? "", quantity: value(row, "Quantity"), unit: value(row, "Unit"),
    dismissalReason: value(row, "Dismissal reason") })).length;
  const open = [...root.querySelectorAll<HTMLInputElement>('.questions input[aria-label^="Answer "]')].filter(input => !input.value.trim()).length;
  return { unchecked, open };
}

/** The quote's own total, still "incomplete" while any row needs a price or a check, or a question is open. */
export function withChecks(price: { total: string; needed: string }, checks: Checks): Summary {
  return { ...price, ...checks, complete: price.needed === "Every row has a price" && checks.unchecked === 0 && checks.open === 0 };
}

/** The review component's own live total ("Total so far £x · complete" or "· incomplete: N rows need a price"), split
 * the way this screen shows it. It follows every edit before a save. Null when the text is not that label. */
export function summaryFromLabel(label: string): { total: string; needed: string } | null {
  const match = /^(Total so far \S+) · (?:(complete)|incomplete: (\d+ rows? needs? a price))$/u.exec(label.trim());
  if (!match) return null;
  return { total: match[1]!, needed: match[2] ? "Every row has a price" : match[3]! };
}

function Summary({ summary, where }: { summary: Summary; where: "top" | "bottom" }) {
  const parts = [summary.needed];
  if (summary.unchecked) parts.push(`${summary.unchecked} ${summary.unchecked === 1 ? "row" : "rows"} to check`);
  if (summary.open) parts.push(`${summary.open} ${summary.open === 1 ? "question" : "questions"} to answer`);
  return <p className="focused-review-total" data-testid={`focused-review-total-${where}`} aria-live={where === "top" ? "polite" : undefined}
    style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "4px 12px", margin: "8px 0", fontWeight: 600 }}>
    <span>{summary.total} · {summary.complete ? "complete" : "incomplete"}</span><span>{parts.join(" · ")}</span>
  </p>;
}

export function FocusedReview({ workspace, jobId }: { workspace: Workspace | null; jobId: string }) {
  const [capture, setCapture] = useState<CaptureWorkspaceResponse | null>(null);
  const [failed, setFailed] = useState<"forbidden" | "missing" | "unavailable" | null>(null);
  // The component keeps unsaved edits to itself; its running total shows them, so the two summaries follow that text.
  // Not read yet (undefined), the label's text, or null once the label is gone (the quote editor has its own totals).
  const [live, setLive] = useState<string | null | undefined>(undefined);
  const [checks, setChecks] = useState<Checks | null>(null);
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
  // Once the scope is confirmed, pricing, the customer and site, and the preview live on the full job. Go there
  // after the confirmation is saved, so nothing typed on this screen is left behind.
  const full = `/jobs/${encodeURIComponent(jobId)}/work`;
  const handOff = capture !== null && capture.status !== "draft";
  useEffect(() => { if (handOff) location.assign(`${full}#quote`); }, [handOff, full]);
  useEffect(() => {
    if (!capture || typeof document === "undefined") return;
    const root = document.querySelector(`[data-testid=focused-review][data-job-id="${CSS.escape(jobId)}"]`);
    if (!root) return;
    const read = () => { setLive(root.querySelector("[data-testid=running-total]")?.textContent ?? null); setChecks(liveChecks(root)); };
    read();
    const watch = new MutationObserver(read);
    watch.observe(root, { subtree: true, childList: true, characterData: true });
    // Typing an answer changes an input's value, which no DOM mutation reports.
    root.addEventListener("input", read);
    return () => { watch.disconnect(); root.removeEventListener("input", read); };
  }, [capture, jobId]);
  const price = !capture || live === null ? null : (live ? summaryFromLabel(live) : null) ?? totalSummary(capture);
  const summary = price && capture ? withChecks(price, checks ?? savedChecks(capture)) : null;
  const links = <p className="focused-review-links" data-testid="focused-review-links" style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
    <a className="btn ghost" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href="#focused-review-words"
      onClick={() => { const words = document.getElementById("focused-review-words"); if (words instanceof HTMLDetailsElement) words.open = true; }}>See the original words</a>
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
      : handOff ? <Empty title="Scope confirmed" text="Opening the full job to price the work, add the customer and site, and preview the quote."/>
      : <>
        {summary && <Summary summary={summary} where="top"/>}
        {/* Inside Legacy, as on the Work page, so the app's own review styles (touch targets, the Move to… sheet) apply. */}
        <Legacy label="Itemised quote"><ReviewProposal key={jobId} result={capture} back={() => location.assign(full)} proofStage={null} beforeProof={null} beforeInvoices={null} finalAccount={null} practiceTools={null} onSnapshot={setCapture} onScope={setCapture}/></Legacy>
        {summary && <Summary summary={summary} where="bottom"/>}
        <details id="focused-review-words"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>The original words saved with this draft</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{capture.source.text}</pre></details>
        {links}
      </>}
    </div>
  </Shell>;
}
