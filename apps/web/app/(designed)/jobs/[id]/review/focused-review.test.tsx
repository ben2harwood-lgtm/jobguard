import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Persistent hook slots, as the site-work card's tests do.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)>, collecting: true }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = typeof value === "function" ? value(hooks.values[slot]) : value; }];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => { if (hooks.collecting) hooks.effects.push(effect); },
}));
import { FocusedReview, liveChecks, rowNeedsCheck, savedChecks, summaryFromLabel, totalSummary, withChecks } from "./focused-review";
import { ReviewProposal } from "../../../../ui/review-proposal";
import { Legacy, Shell } from "../../../designed-ui";

const jobId = "00000000-0000-4000-8000-0000000000a1";
const line = (n: number, room: string, pence: number | null) => ({ id: `00000000-0000-4000-8000-00000000010${n}`, scopeItemId: `00000000-0000-4000-8000-00000000020${n}`,
  description: { value: `Item ${n}` }, quantity: { value: "1" }, unit: { value: null }, unitPricePence: { value: pence }, room, category: "Other", sourceExcerpt: `Item ${n}` });
const capture = { version: 1, environment: "synthetic_demo", captureId: "00000000-0000-4000-8000-0000000000c1", jobId,
  proposalId: "00000000-0000-4000-8000-0000000000d1", reviewId: "00000000-0000-4000-8000-0000000000e1",
  source: { version: 1, kind: "text", text: "Kitchen item one, bathroom item two", acquisition: null, audioByteLength: 0 },
  proposal: { title: "Three rooms", lines: [line(1, "Kitchen", 10000), line(2, "Bathroom", null), line(3, "Hall", 2550)], questions: [] },
  review: null, status: "draft" };

const request = vi.fn<typeof fetch>();
type Node = React.ReactElement<Record<string, unknown>>;
function nodes(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement<{ children?: React.ReactNode }>(tree)) return [];
  return [tree as Node, ...nodes(tree.props.children)];
}
const text = (tree: React.ReactNode): string => Array.isArray(tree) ? tree.map(text).join("")
  : React.isValidElement<{ children?: React.ReactNode }>(tree) ? text(tree.props.children) : tree == null || typeof tree === "boolean" ? "" : String(tree);
function render() { hooks.slot = 0; return FocusedReview({ workspace: null, jobId }); }
async function mount() {
  render(); hooks.collecting = false;
  hooks.effects.forEach(effect => effect());
  await vi.waitFor(() => expect(nodes(render()).some(node => node.type === ReviewProposal)).toBe(true));
}

beforeEach(() => {
  hooks.values = []; hooks.effects = []; hooks.collecting = true; request.mockReset();
  request.mockResolvedValue(Response.json(capture));
  vi.stubGlobal("React", React); vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("V2-SQ-N focused review screen", () => {
  it("shows only the review, the running total twice and the two links, inside the designed shell", async () => {
    await mount();
    const tree = render();
    expect(tree.type).toBe(Shell);
    expect(tree.props.title).toBe("Three rooms");
    expect(request).toHaveBeenCalledWith(`/api/jobs/${jobId}/proposal`, { cache: "no-store" });
    const all = nodes(tree);
    const reviews = all.filter(node => node.type === ReviewProposal);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.props.result).toEqual(capture);
    // Nothing from the Work page's other sections: every proof, practice and final-account slot is explicitly empty,
    // as the quote editor fills finalAccount and practiceTools with its own panels unless they are null.
    for (const slot of ["proofStage", "beforeProof", "beforeInvoices", "finalAccount", "practiceTools"]) expect(reviews[0]!.props[slot]).toBeNull();
    // The only components on the screen are the shell, the review (inside Legacy, so the app's review styles apply) and the total line.
    const components = new Set(all.map(node => node.type).flatMap(type => typeof type === "function" ? [type.name] : []));
    expect([...components].sort()).toEqual(["Legacy", "ReviewProposal", "Shell", "Summary"]);
    const legacy = all.find(node => node.type === Legacy)!;
    expect(nodes(legacy.props.children as React.ReactNode).filter(node => node.type === ReviewProposal)).toHaveLength(1);
    // The total line, once above the review and once below it.
    const order = all.filter(node => node.type === ReviewProposal || (typeof node.type === "function" && node.type.name === "Summary"));
    expect(order.map(node => node.type === ReviewProposal ? "review" : node.props.where)).toEqual(["top", "review", "bottom"]);
    const links = all.filter(node => node.type === "a").map(node => [text(node.props.children as React.ReactNode), node.props.href]);
    expect(links).toEqual([["See the original words", "#focused-review-words"], ["Open the full job", `/jobs/${jobId}/work`]]);
  });

  it("totals the priced rows and counts the rows still needing a price", () => {
    expect(totalSummary(capture as never)).toEqual({ total: "Total so far £125.50", needed: "1 row needs a price", rows: 3 });
    const priced = { ...capture, proposal: { ...capture.proposal, lines: [line(1, "Kitchen", 10000)] } };
    expect(totalSummary(priced as never).needed).toBe("Every row has a price");
  });

  it("keeps a saved review's rows after save, so the total follows the saved prices", async () => {
    await mount();
    const review = nodes(render()).find(node => node.type === ReviewProposal)!;
    const saved = { ...capture, review: { version: "proposal_review_v1", reviewId: capture.reviewId, proposalId: capture.proposalId, jobId, revision: 1,
      lines: capture.proposal.lines.map(l => ({ id: l.id, scopeItemId: l.scopeItemId, origin: "proposal", description: l.description.value, room: l.room,
        category: l.category, quantity: "1", unit: "item", unitPricePence: 5000, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: l.sourceExcerpt })),
      questions: [] } };
    (review.props.onSnapshot as (snapshot: unknown) => void)(saved);
    const summaries = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
    expect(summaries.map(node => node.props.summary)).toEqual([1, 2].map(() =>
      ({ total: "Total so far £150.00", needed: "Every row has a price", rows: 3, unchecked: 0, open: 0, complete: true })));
  });

  it("reads the review's live total, so unsaved edits show in both summaries", () => {
    expect(summaryFromLabel("Total so far £3,150.00 · complete")).toEqual({ total: "Total so far £3,150.00", needed: "Every row has a price" });
    expect(summaryFromLabel("Total so far £100.00 · incomplete: 1 row needs a price")).toEqual({ total: "Total so far £100.00", needed: "1 row needs a price" });
    expect(summaryFromLabel("Total so far £0.00 · incomplete: 3 rows need a price")).toEqual({ total: "Total so far £0.00", needed: "3 rows need a price" });
    expect(summaryFromLabel("Something else")).toBeNull();
  });

  it("says plainly when the job has no draft, and links to the full job", async () => {
    request.mockResolvedValue(new Response(null, { status: 404 }));
    render(); hooks.collecting = false; hooks.effects.forEach(effect => effect());
    await vi.waitFor(() => expect(nodes(render()).some(node => node.props.title === "This job has no draft to check")).toBe(true));
    expect(nodes(render()).filter(node => node.type === "a").map(node => node.props.href)).toEqual([`/jobs/${jobId}/work`]);
    expect(nodes(render()).some(node => node.type === ReviewProposal)).toBe(false);
  });
  it("stays incomplete while any row is unchecked or a question is open, and says how many", async () => {
    // A fresh draft: every row is still proposed and its questions are unanswered.
    const asked = { ...capture, proposal: { ...capture.proposal, questions: [{ question: { value: "Which tiles?" } }] } };
    expect(savedChecks(asked as never)).toEqual({ unchecked: 3, open: 1 });
    const priced = { total: "Total so far £10.00", needed: "Every row has a price" };
    expect(withChecks(priced, { unchecked: 0, open: 0 }).complete).toBe(true);
    expect(withChecks(priced, { unchecked: 1, open: 0 }).complete).toBe(false);
    expect(withChecks(priced, { unchecked: 0, open: 1 }).complete).toBe(false);
    expect(withChecks({ ...priced, needed: "1 row needs a price" }, { unchecked: 0, open: 0 }).complete).toBe(false);
    request.mockResolvedValue(Response.json(asked));
    await mount();
    const [top] = nodes(render()).filter(node => typeof node.type === "function" && node.type.name === "Summary");
    expect(top!.props.summary).toMatchObject({ unchecked: 3, open: 1, complete: false });
    const shown = (top!.type as (props: unknown) => React.ReactNode)(top!.props);
    expect(text(shown)).toBe("Total so far £125.50 · incomplete1 row needs a price · 3 rows to check · 1 question to answer");
  });

  it("counts a row Confirm scope would refuse: unchosen, no description, accepted without quantity or unit, dismissed without reason", () => {
    const row = { disposition: "accepted", description: "Tile the floor", quantity: "6", unit: "m2", dismissalReason: null };
    expect(rowNeedsCheck(row)).toBe(false);
    expect(rowNeedsCheck({ ...row, unit: "" })).toBe(true);
    expect(rowNeedsCheck({ ...row, unit: null })).toBe(true);
    expect(rowNeedsCheck({ ...row, quantity: " " })).toBe(true);
    expect(rowNeedsCheck({ ...row, description: " " })).toBe(true);
    expect(rowNeedsCheck({ ...row, disposition: "proposed" })).toBe(true);
    expect(rowNeedsCheck({ ...row, disposition: "dismissed", dismissalReason: "" })).toBe(true);
    expect(rowNeedsCheck({ ...row, disposition: "dismissed", dismissalReason: "Customer will do it" })).toBe(false);
    expect(rowNeedsCheck({ ...row, disposition: "merged", quantity: null })).toBe(false);
  });

  it("reads rows to check and empty answers from the review on screen, so unsaved edits count", () => {
    const line = (disposition: string, fields: Record<string, string>) => ({
      querySelector: (selector: string) => selector.includes("strong") ? { textContent: disposition }
        : (label => label in fields ? { value: fields[label]! } : null)(/aria-label\^="(.+) "/u.exec(selector)![1]!) });
    const full = { Description: "Tile", Quantity: "6", Unit: "m2" };
    const rows = [line("proposed", full), line("accepted", full), line("accepted", { ...full, Unit: "" }),
      line("dismissed", { ...full, "Dismissal reason": "" }), line("dismissed", { ...full, "Dismissal reason": "Not needed" })];
    const answer = (value: string) => ({ value });
    const root = { querySelectorAll: (selector: string) => selector === ".review-line" ? rows : [answer(""), answer("Grey"), answer("  ")] };
    expect(liveChecks(root as never)).toEqual({ unchecked: 3, open: 2 });
  });

  it("hands off to the full job's quote once the scope is confirmed, so pricing and the customer step happen there", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    await mount();
    const review = nodes(render()).find(node => node.type === ReviewProposal)!;
    (review.props.onSnapshot as (snapshot: unknown) => void)({ ...capture, status: "scoped" });
    hooks.effects = []; hooks.collecting = true;
    const tree = render();
    hooks.collecting = false;
    hooks.effects.forEach(effect => effect());
    expect(assign).toHaveBeenCalledWith(`/jobs/${jobId}/work#quote`);
    const all = nodes(tree);
    expect(all.some(node => node.type === ReviewProposal)).toBe(false);
    expect(all.some(node => node.props.title === "Scope confirmed")).toBe(true);
  });

  for (const status of [401, 403, 404]) it(`shows another firm's job (${status}) with no rows and no total`, async () => {
    request.mockResolvedValue(Response.json({ code: "NOT_FOUND" }, { status }));
    render(); hooks.collecting = false; hooks.effects.forEach(effect => effect());
    const title = status === 404 ? "This job has no draft to check" : "You cannot open this job";
    await vi.waitFor(() => expect(nodes(render()).some(node => node.props.title === title)).toBe(true));
    const all = nodes(render());
    expect(all.some(node => node.type === ReviewProposal)).toBe(false);
    expect(all.some(node => typeof node.type === "function" && node.type.name === "Summary")).toBe(false);
    expect(text(render())).not.toMatch(/£|Total so far/u);
  });
});
