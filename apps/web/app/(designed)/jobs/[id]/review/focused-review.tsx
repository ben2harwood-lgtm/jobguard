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
import { assertReviewConfirmable, proposalReviewV1 } from "@jobguard/core";

export function DesignedReview({ jobId }: { jobId: string }) {
  return <Screen title="Check your quote" active="jobs">{workspace => <FocusedReview key={`${workspace.tenantId}:${jobId}`} workspace={workspace} jobId={jobId}/>}</Screen>;
}

type Checks = { unchecked: number; open: number };
type Summary = { total: string; needed: string; unchecked: number; open: number; unsaved: boolean; complete: boolean };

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

/** Confirm scope's own rule (packages/core assertReviewConfirmable) on the saved review. A fresh draft has no
 * saved review and is not confirmable yet. */
export function savedConfirmable(capture: CaptureWorkspaceResponse) {
  if (!capture.review) return false;
  try { assertReviewConfirmable(proposalReviewV1.parse(capture.review)); return true; } catch { return false; }
}

/** Rows still to choose and questions still to answer, from the saved draft (before the screen has read the review). */
export function savedChecks(capture: CaptureWorkspaceResponse): Checks {
  if (!capture.review) return { unchecked: reviewRows(capture).length, open: capture.proposal.questions.length };
  return { unchecked: capture.review.lines.filter(line => line.disposition === "proposed").length,
    open: capture.review.questions.filter(question => question.disposition !== "answered").length };
}

/** The same counts from the review on screen, so unsaved choices show: each row still proposed, each empty answer. */
export function liveChecks(root: ParentNode): Checks {
  const unchecked = [...root.querySelectorAll(".review-line .review-line-head > strong")].filter(node => node.textContent?.trim() === "proposed").length;
  const open = [...root.querySelectorAll<HTMLInputElement>('.questions input[aria-label^="Answer "]')].filter(input => !input.value.trim()).length;
  return { unchecked, open };
}

/** "complete" only when every row has a price, nothing is left to choose or answer, nothing is unsaved, and the saved
 * review passes Confirm scope's own rule. Otherwise "incomplete", with what is left. */
export function withChecks(price: { total: string; needed: string }, checks: Checks, confirmable: boolean, unsaved: boolean): Summary {
  return { ...price, ...checks, unsaved,
    complete: price.needed === "Every row has a price" && checks.unchecked === 0 && checks.open === 0 && !unsaved && confirmable };
}

function Summary({ summary, where }: { summary: Summary; where: "top" | "bottom" }) {
  const parts = [summary.needed];
  if (summary.unchecked) parts.push(`${summary.unchecked} ${summary.unchecked === 1 ? "row" : "rows"} to check`);
  if (summary.open) parts.push(`${summary.open} ${summary.open === 1 ? "question" : "questions"} to answer`);
  if (summary.unsaved) parts.push("unsaved changes");
  if (!summary.complete && parts.length === 1 && summary.needed === "Every row has a price") parts.push("check each row before confirming");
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
  // Unsaved edits in the review: leaving for the full job saves them first (the review's own Save), or stays.
  const [nav] = useState(() => ({ dirty: false, leaving: false }));
  const [unsaved, setUnsaved] = useState(false);
  const [leaveProblem, setLeaveProblem] = useState("");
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
  const snapshot = (next: CaptureWorkspaceResponse) => {
    nav.dirty = false;
    setUnsaved(false);
    setCapture(next);
    if (nav.leaving && next.status === "draft") { nav.leaving = false; location.assign(full); }
  };
  const root = () => typeof document === "undefined" ? null : document.querySelector(`[data-testid=focused-review][data-job-id="${CSS.escape(jobId)}"]`);
  /** Open the full job. With unsaved edits, save them through the review's own Save first; if that does not land,
   * stay here and say so, so nothing typed is lost. */
  const leave = () => {
    const save = [...(root()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(button => button.textContent?.trim() === "Save review");
    if (!nav.dirty || !save) { location.assign(full); return; }
    nav.leaving = true;
    setLeaveProblem("");
    save.click();
    setTimeout(() => {
      if (!nav.leaving) return;
      nav.leaving = false;
      setLeaveProblem("Your changes are not saved yet, so this page stayed open. Check the review, save it, then open the full job.");
    }, 15_000);
  };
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
    // State set inside a native listener renders before React's own onChange sees the same event, which resets a
    // controlled input to its old value. So these listeners record now and render on the next task.
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (fn: () => void) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, 0); timers.add(timer); };
    const typed = () => later(read);
    root.addEventListener("input", typed);
    // Any typing, choice or row action in the review is an unsaved edit until the next save lands.
    const edited = (event: Event) => {
      const target = event.target as Element | null;
      if (!target?.closest?.("[data-focused-review-editor]")) return;
      if (event.type === "click" && target.closest("button")?.textContent?.trim() === "Save review") return;
      if (event.type === "click" && !target.closest("button")) return;
      nav.dirty = true; later(() => { if (nav.dirty) setUnsaved(true); });
    };
    for (const name of ["input", "change", "click"]) root.addEventListener(name, edited);
    return () => { watch.disconnect(); timers.forEach(clearTimeout); root.removeEventListener("input", typed); for (const name of ["input", "change", "click"]) root.removeEventListener(name, edited); };
  }, [capture, jobId]);
  const price = !capture || live === null ? null : (live ? summaryFromLabel(live) : null) ?? totalSummary(capture);
  const summary = price && capture ? withChecks(price, checks ?? savedChecks(capture), savedConfirmable(capture), unsaved) : null;
  const links = <p className="focused-review-links" data-testid="focused-review-links" style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
    <a className="btn ghost" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href="#focused-review-words"
      onClick={() => { const words = document.getElementById("focused-review-words"); if (words instanceof HTMLDetailsElement) words.open = true; }}>See the original words</a>
    <a className="btn" style={{ minHeight: 44, display: "inline-flex", alignItems: "center" }} href={full}
      onClick={event => { if (nav.dirty) { event.preventDefault(); leave(); } }}>Open the full job</a>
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
        <div data-focused-review-editor=""><Legacy label="Itemised quote"><ReviewProposal key={jobId} result={capture} back={leave} proofStage={null} beforeProof={null} beforeInvoices={null} finalAccount={null} practiceTools={null} onSnapshot={snapshot} onScope={snapshot}/></Legacy></div>
        {summary && <Summary summary={summary} where="bottom"/>}
        <details id="focused-review-words"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>The original words saved with this draft</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{capture.source.text}</pre></details>
        {leaveProblem && <p role="alert">{leaveProblem}</p>}
        {links}
      </>}
    </div>
  </Shell>;
}
