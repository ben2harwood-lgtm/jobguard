import { expect, it } from "vitest";
import { assertReviewConfirmable, reviewLineageProblems, type ProposalReview } from "./review.js";

// RT-FIX-24 repair 8 (desktop review 7309095467 P2): the server enforces the review's lineage on save and confirm.
const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
type Line = ProposalReview["lines"][number];
const line = (n: number, over: Partial<Line> = {}): Line => ({ id: id(100 + n), scopeItemId: id(200 + n), origin: "human", description: `Row ${n}`, room: "Kitchen",
  category: "Work", quantity: "1", unit: "item", unitPricePence: 10000, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: null, ...over });
const review = (lines: Line[]): ProposalReview => ({ version: "proposal_review_v1", reviewId: id(1), proposalId: id(2), jobId: id(3), revision: 0, lines, questions: [] });
const split = (parent: number, part: number, over: Partial<Line> = {}) => line(part, { parentScopeItemIds: [id(200 + parent)], ...over });

it("refuses a split with more than two live parts, even after they are merged", () => {
  const parts = [2, 3, 4, 5].map(n => split(1, n, { disposition: "merged" }));
  const merged = line(6, { unitPricePence: 40000, parentScopeItemIds: parts.map(p => p.scopeItemId) });
  const lines = [line(1, { disposition: "dismissed", dismissalReason: "Not required" }), ...parts, merged];
  expect(reviewLineageProblems({ lines })).toEqual([expect.stringMatching(/split more than once/u)]);
  // #1132: the replaced-row check (overlappingCountedRows) refuses this shape first, with its own message.
  expect(() => assertReviewConfirmable(review(lines))).toThrow(/split more than once|replaced row cannot be confirmed/u);
});
it("refuses a parent counted beside its own parts", () => {
  const lines = [line(1), split(1, 2), split(1, 3)];
  // #1132: the replaced-row check (overlappingCountedRows) refuses this shape first, with its own message.
  expect(() => assertReviewConfirmable(review(lines))).toThrow(/also counts|replaced row cannot be confirmed/u);
});
it("refuses a combined row above quantity 1", () => {
  const lines = [line(1, { disposition: "merged" }), line(2, { disposition: "merged" }), line(3, { quantity: "2", parentScopeItemIds: [id(201), id(202)] })];
  expect(() => assertReviewConfirmable(review(lines))).toThrow(/quantity stays 1/u);
});
it("accepts an ordinary split and a merge of its two parts", () => {
  const lines = [line(1, { disposition: "split" }), split(1, 2, { disposition: "merged" }), split(1, 3, { disposition: "merged" }), line(4, { parentScopeItemIds: [id(202), id(203)] })];
  expect(reviewLineageProblems({ lines })).toEqual([]);
  expect(() => assertReviewConfirmable(review(lines))).not.toThrow();
});
