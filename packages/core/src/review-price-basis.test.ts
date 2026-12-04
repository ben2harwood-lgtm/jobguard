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
it("#1165 desktop review 7310747560 P1: a counted row that takes in a room's one price without its marker is refused", async () => {
  const { reviewLineageProblems } = await import("./review.js");
  const base = review("1", "room_total");
  const parent = { ...base.lines[0]!, disposition: "merged" as const };
  const child = { ...parent, id: id(6), scopeItemId: id(7), origin: "human" as const, description: "Fit units + Omitted item", disposition: "accepted" as const,
    parentScopeItemIds: [parent.scopeItemId, id(9)], sourceExcerpt: null, priceBasis: undefined };
  const other = { ...parent, id: id(8), scopeItemId: id(9), origin: "human" as const, description: "Omitted item", unitPricePence: 0, sourceExcerpt: null, priceBasis: undefined };
  expect(reviewLineageProblems({ lines: [parent, other, child] })).toEqual([expect.stringMatching(/takes in a room's one price without keeping it/u)]);
  expect(() => assertReviewConfirmable({ ...base, lines: [parent, other, child] })).toThrow(/without keeping it/u);
  expect(reviewLineageProblems({ lines: [parent, other, { ...child, priceBasis: "room_total" as const }] })).toEqual([]);
});
it("#1165 pre-review 7310943897: splitting a room's one price itemises it, so its parts confirm without the marker", () => {
  const base = review("1", "room_total");
  const parent = { ...base.lines[0]!, disposition: "split" as const };
  const part = (n: number, pence: number) => ({ ...parent, id: id(10 + n), scopeItemId: id(20 + n), origin: "human" as const, description: `Fit units — part ${n}`,
    unitPricePence: pence, disposition: "accepted" as const, parentScopeItemIds: [parent.scopeItemId], sourceExcerpt: null, priceBasis: undefined });
  expect(() => assertReviewConfirmable({ ...base, lines: [parent, part(1, 50000), part(2, 40000)] })).not.toThrow();
});
