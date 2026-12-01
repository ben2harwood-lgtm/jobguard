import { z } from "zod";
import { MAX_MONEY_PENCE } from "./money.js";
import { parseQuantity } from "./quantity.js";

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
  // RT-FIX-24 (#1132 P1-5, migration 2108): a single row priced in place as the room's one price.
  priceBasis: z.literal("room_total").nullable().optional(),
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
 * RT-FIX-24 repair 8 (desktop review 7309095467 P2): the server keeps the review's lineage honest on every save and
 * confirm, as the review screen does. Returns plain reasons; an empty list means the lines are consistent.
 * - A split's parts (rows whose one parent is that row, not dismissed) are at most two.
 * - No counted row also counts through another counted row's lineage (a row and its own parent or part).
 * - A combined row (two or more parents) or a room's one price stays at quantity 1.
 * - A counted row whose parent held a room's one price holds it too (#1165).
 */
export function reviewLineageProblems(review: Pick<ProposalReview, "lines">): string[] {
  const counted = (line: ProposalReview["lines"][number]) => line.disposition === "accepted" || line.disposition === "proposed";
  const byScope = new Map(review.lines.map(line => [line.scopeItemId, line]));
  const problems: string[] = [];
  for (const line of review.lines) {
    const parts = review.lines.filter(part => part.parentScopeItemIds.length === 1 && part.parentScopeItemIds[0] === line.scopeItemId && part.disposition !== "dismissed");
    if (parts.length > 2) problems.push(`“${line.description}” was split more than once`);
  }
  for (const line of review.lines.filter(counted)) {
    const seen = new Set<string>(), stack = [...line.parentScopeItemIds];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = byScope.get(id);
      if (parent && counted(parent)) { problems.push(`“${line.description}” counts work that “${parent.description}” also counts`); break; }
      stack.push(...(parent?.parentScopeItemIds ?? []));
    }
    // #1165 desktop review 7310747560 P1: a counted row built from a room's one price carries that marker too, or the
    // room would reload as itemised and take more rows on top of its fixed price.
    if ((line as { priceBasis?: string | null }).priceBasis !== "room_total"
      // Merge edges only (pre-review 7310943897): a split of the room's one price itemises it, so its parts carry no marker.
      && line.parentScopeItemIds.some(id => { const parent = byScope.get(id) as ({ priceBasis?: string | null } & ProposalReview["lines"][number]) | undefined;
        return parent?.disposition === "merged" && parent.priceBasis === "room_total"; }))
      problems.push(`“${line.description}” takes in a room's one price without keeping it; clear the room price first`);
    if ((line.parentScopeItemIds.length >= 2 || (line as { priceBasis?: string | null }).priceBasis === "room_total") && line.quantity !== null && !/^1(?:\.0{1,6})?$/u.test(line.quantity))
      problems.push(`“${line.description}” combines rows or is a room's one price, so its quantity stays 1`);
  }
  return problems;
}

export function assertReviewLineage(review: Pick<ProposalReview, "lines">): void {
  const problems = reviewLineageProblems(review);
  if (problems.length) throw new ReviewIncompleteError(`The review's rows overlap: ${problems.slice(0, 5).join("; ")}`);
}

/** Confirmation readiness is intentionally narrower than quote-issue readiness: pricing remains M1-4. */
export function assertReviewConfirmable(review: ProposalReview): void {
  proposalReviewV1.parse(review);
  if (review.lines.some((line) => line.disposition === "proposed")) throw new ReviewIncompleteError("Every proposed line needs an explicit disposition");
  if (review.questions.some((question) => question.blocking && question.disposition !== "answered")) throw new ReviewIncompleteError("Blocking questions must be answered");
  if (review.questions.some((question) => !question.blocking && question.disposition === "unresolved")) throw new ReviewIncompleteError("Non-blocking questions require a visible disposition");
  const promoted = review.lines.filter((line) => line.disposition === "accepted");
  if (!promoted.length) throw new ReviewIncompleteError("At least one scope line must be confirmed");
  for (const line of promoted) {
    if (line.quantity === null || line.unit === null) throw new ReviewIncompleteError("Confirmed scope needs quantity and unit before quoting");
    // A row that is a room's one price stays at quantity 1, or the fixed price would be multiplied (#1132 P1-5).
    if (line.priceBasis === "room_total" && !/^1(?:\.0{1,6})?$/u.test(line.quantity)) throw new ReviewIncompleteError("A room's one price stays at quantity 1");
  }
  // RT-FIX-24 repair 8 (P2): the review's lineage, after the per-line rules so their own messages come first.
  assertReviewLineage(review);
}
