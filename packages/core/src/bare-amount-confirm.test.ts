import { expect, it } from "vitest";
import { assertReviewConfirmable, type ProposalReview } from "./review.js";

// SQ-29: the server confirm (ConfirmProposalReview -> assertReviewConfirmable) enforces the review screen's Q137 block:
// a pre-filled bare amount answered with anything but a yes cannot be confirmed while its £ stays on the row.
const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
type Line = ProposalReview["lines"][number];
const line = (over: Partial<Line> = {}): Line => ({ id: id(101), scopeItemId: id(201), origin: "proposal", description: "Fit the vanity unit", room: "Bathroom",
  category: "Work", quantity: "1", unit: "item", unitPricePence: 60000, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: null, ...over });
const ask = "You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?";
const review = (answer: string, over: Partial<Line> = {}): ProposalReview => ({ version: "proposal_review_v1", reviewId: id(1), proposalId: id(2), jobId: id(3), revision: 1,
  lines: [line(over)], questions: [{ id: id(301), question: ask, blocking: true, disposition: "answered", answer }] });

it.each(["no", "No, it's 600 mm", "£700", "not sure"])("refuses to confirm the pre-filled £600 after %s", answer => {
  expect(() => assertReviewConfirmable(review(answer))).toThrow(expect.objectContaining({ code: "REVIEW_INCOMPLETE", message: expect.stringMatching(/Fit the vanity unit.*not confirmed/u) }));
});
it.each(["yes", "£600"])("confirms after %s", answer => {
  expect(() => assertReviewConfirmable(review(answer))).not.toThrow();
});
it("confirms once the builder changes the price or clears it, even after a no", () => {
  expect(() => assertReviewConfirmable(review("no", { unitPricePence: 45000 }))).not.toThrow();
  expect(() => assertReviewConfirmable(review("no", { unitPricePence: null }))).not.toThrow();
});
it("still refuses when the row was renamed but keeps the unchanged £600", () => {
  expect(() => assertReviewConfirmable(review("no", { description: "Vanity unit" }))).toThrow(/Vanity unit.*not confirmed/u);
});
