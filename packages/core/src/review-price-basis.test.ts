import { expect, it } from "vitest";
import { assertReviewConfirmable, proposalReviewV1, type ProposalReview } from "./review.js";

// #1132 P1-5 (migration 2108): a single row priced in place as the room's one price stays at quantity 1 at confirmation.
const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const review = (quantity: string, priceBasis?: "room_total" | null): ProposalReview => ({
  version: "proposal_review_v1", reviewId: id(1), proposalId: id(2), jobId: id(3), revision: 0, questions: [],
  lines: [{ id: id(4), scopeItemId: id(5), origin: "proposal", description: "Fit units", room: "Kitchen", category: "Joinery",
    quantity, unit: "item", unitPricePence: 90000, disposition: "accepted", dismissalReason: null, parentScopeItemIds: [],
    sourceExcerpt: "fit units", ...(priceBasis === undefined ? {} : { priceBasis }) }],
});

it.each(["2", "0", "1.5"])("refuses a room's one price at quantity %s", quantity => {
  expect(() => assertReviewConfirmable(review(quantity, "room_total"))).toThrow("A room's one price stays at quantity 1");
});
it.each(["1", "1.00"])("confirms a room's one price at quantity %s", quantity => {
  expect(() => assertReviewConfirmable(review(quantity, "room_total"))).not.toThrow();
});
it("an ordinary row (no basis, or null) still confirms at quantity 2", () => {
  expect(() => assertReviewConfirmable(review("2"))).not.toThrow();
  expect(() => assertReviewConfirmable(review("2", null))).not.toThrow();
});
it("accepts no other basis", () => {
  expect(proposalReviewV1.safeParse({ ...review("1"), lines: [{ ...review("1").lines[0]!, priceBasis: "per_unit" }] }).success).toBe(false);
});
