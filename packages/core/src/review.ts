import { z } from "zod";
import { MAX_MONEY_PENCE, money } from "./money.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";

export const REVIEW_CONTRACT_VERSION = "proposal_review_v1" as const;
const uuid = z.guid({ error: "Invalid uuid" });
const nullableCommercial = z.object({
  quantity: z.string().refine((value) => {
    try { parseQuantity(value); return true; } catch { return false; }
  }, "Quantity must be a non-negative canonical decimal with at most six fractional places").nullable(),
  unit: z.string().min(1).max(40).nullable(),
  unitPricePence: z.number().int().nonnegative().max(MAX_MONEY_PENCE).nullable(),
});

export const reviewLineV1 = z.object({
  id: uuid,
  scopeItemId: uuid,
  origin: z.enum(["proposal", "human"]),
  description: z.string().trim().min(1).max(500),
  room: z.string().trim().min(1).max(100),
  category: z.string().trim().min(1).max(100),
  ...nullableCommercial.shape,
  disposition: z.enum(["proposed", "accepted", "dismissed", "split", "merged"]),
  dismissalReason: z.string().trim().min(1).max(200).nullable(),
  parentScopeItemIds: z.array(uuid),
  sourceExcerpt: z.string().max(1_000).nullable(),
}).strict().superRefine((line, context) => {
  if ((line.disposition === "dismissed") !== (line.dismissalReason !== null)) {
    context.addIssue({ code: "custom", message: "Dismissed lines require a reason, and only dismissed lines may have one" });
  }
  if (line.origin === "human" && line.sourceExcerpt !== null) context.addIssue({ code: "custom", message: "Human lines cannot claim an extracted excerpt" });
});

export const reviewQuestionV1 = z.object({
  id: uuid, question: z.string().min(1).max(500), blocking: z.boolean(),
  disposition: z.enum(["unresolved", "answered", "carry_to_quote"]), answer: z.string().trim().min(1).max(500).nullable(),
}).strict().superRefine((question, context) => {
  if (question.disposition === "answered" && !question.answer) context.addIssue({ code: "custom", message: "Answered questions require an answer" });
  if (question.disposition !== "answered" && question.answer) context.addIssue({ code: "custom", message: "Only answered questions may contain an answer" });
});

export const proposalReviewV1 = z.object({
  version: z.literal(REVIEW_CONTRACT_VERSION), reviewId: uuid, proposalId: uuid, jobId: uuid,
  revision: z.number().int().nonnegative(), lines: z.array(reviewLineV1), questions: z.array(reviewQuestionV1),
}).strict();
export type ProposalReview = z.infer<typeof proposalReviewV1>;

export class ReviewConflictError extends Error { readonly code = "REVIEW_REVISION_CONFLICT"; }
export class ReviewIncompleteError extends Error { readonly code = "REVIEW_INCOMPLETE"; }

export function reconciliationSummary(review: ProposalReview) {
  const count = (kind: ProposalReview["lines"][number]["disposition"]) => review.lines.filter((line) => line.disposition === kind).length;
  return {
    proposed: review.lines.filter((line) => line.origin === "proposal").length,
    accepted: count("accepted"), dismissed: count("dismissed"),
    splitOrMerged: count("split") + count("merged"),
    humanAdded: review.lines.filter((line) => line.origin === "human").length,
  };
}

/**
 * A row that a merge, split or one room price replaced must not be confirmed beside the row that replaced it:
 * the same work would be charged twice. Every ancestor of an accepted row (through parentScopeItemIds) must be
 * retired (merged, split or dismissed), never accepted or still proposed.
 */
export function assertNoReplacedRowCounted(review: ProposalReview): void {
  const byScope = new Map(review.lines.map((line) => [line.scopeItemId, line] as const));
  for (const line of review.lines) {
    if (line.disposition !== "accepted") continue;
    const seen = new Set<string>(), queue = [...line.parentScopeItemIds];
    while (queue.length) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = byScope.get(id);
      if (!parent) continue;
      if (parent.disposition === "accepted" || parent.disposition === "proposed") {
        throw new ReviewIncompleteError("A replaced row cannot be confirmed beside the row that replaced it");
      }
      queue.push(...parent.parentScopeItemIds);
    }
  }
  /* Seventh desktop review P1: two accepted rows can also overlap through a retired ancestor they share (a merge that
   * took row A, beside a split part of A). The same rule as the review screen: work is consumed where a combined row's
   * own edge enters it; a split divides its parent's work, so rows that meet only above a split they share are valid. */
  const combined = (line: ProposalReview["lines"][number]) => line.parentScopeItemIds.length >= 2
    || (line.parentScopeItemIds.length === 1 && byScope.get(line.parentScopeItemIds[0]!)?.disposition === "merged");
  const ancestors = (line: ProposalReview["lines"][number]) => {
    const seen = new Set<string>(), queue = [...line.parentScopeItemIds];
    while (queue.length) { const id = queue.pop()!; if (seen.has(id)) continue; seen.add(id); queue.push(...(byScope.get(id)?.parentScopeItemIds ?? [])); }
    return seen;
  };
  const reach = (start: ProposalReview["lines"][number]) => {
    const consumed = new Set<string>(), all = new Set<string>(), seen = new Set<string>(), stack = [start];
    while (stack.length) {
      const row = stack.pop()!;
      if (seen.has(row.scopeItemId)) continue;
      seen.add(row.scopeItemId);
      const merge = combined(row);
      for (const id of row.parentScopeItemIds) { all.add(id); if (merge) consumed.add(id); const parent = byScope.get(id); if (parent) stack.push(parent); }
    }
    return { consumed, all };
  };
  const accepted = review.lines.filter((line) => line.disposition === "accepted"), reached = new Map(accepted.map((line) => [line, reach(line)] as const));
  for (let i = 0; i < accepted.length; i++) for (let j = i + 1; j < accepted.length; j++) {
    const a = reached.get(accepted[i]!)!, b = reached.get(accepted[j]!)!;
    const shared = [...a.all].filter((id) => b.all.has(id)), under = new Set<string>();
    for (const id of shared) { const row = byScope.get(id); if (row?.disposition === "split") for (const above of ancestors(row)) under.add(above); }
    if (shared.some((id) => (a.consumed.has(id) || b.consumed.has(id)) && !under.has(id))) {
      throw new ReviewIncompleteError("A replaced row cannot be confirmed beside the row that replaced it");
    }
  }
}

/** Confirmation readiness is intentionally narrower than quote-issue readiness: pricing remains M1-4. */
export function assertReviewConfirmable(review: ProposalReview): void {
  proposalReviewV1.parse(review);
  if (review.lines.some((line) => line.disposition === "proposed")) throw new ReviewIncompleteError("Every proposed line needs an explicit disposition");
  if (review.questions.some((question) => question.blocking && question.disposition !== "answered")) throw new ReviewIncompleteError("Blocking questions must be answered");
  if (review.questions.some((question) => !question.blocking && question.disposition === "unresolved")) throw new ReviewIncompleteError("Non-blocking questions require a visible disposition");
  const promoted = review.lines.filter((line) => line.disposition === "accepted");
  assertNoReplacedRowCounted(review);
  if (!promoted.length) throw new ReviewIncompleteError("At least one scope line must be confirmed");
  for (const line of promoted) {
    if (line.quantity === null || line.unit === null) throw new ReviewIncompleteError("Confirmed scope needs quantity and unit before quoting");
    // #1132 review: a row whose price times quantity passes the quote limit is the builder's to fix, never a 503.
    if (line.unitPricePence !== null) {
      try { calculateNetLine(parseQuantity(line.quantity), money(line.unitPricePence)); }
      catch { throw new ReviewIncompleteError(`${line.description}: the price times the quantity is beyond the quote limit. Check both.`); }
    }
  }
}
