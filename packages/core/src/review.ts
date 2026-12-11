import { z } from "zod";
import { MAX_MONEY_PENCE, money } from "./money.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";
import { unconfirmedBareRows } from "./bare-amount-answer.js";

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

type LineageRow = Pick<ProposalReview["lines"][number], "scopeItemId" | "parentScopeItemIds" | "disposition">;
const MAX_LINEAGE_CLAIMS = 100_000;
// The walks up the piece tree that check a combined row's own parents (each step is one array read).
const MAX_LINEAGE_STEPS = 2_000_000;

/**
 * Pairs of counted rows that would charge the same work twice, found in one pass over the lineage.
 *
 * Each counted row claims pieces of the original rows' work. A row with no parents is its own piece. A combined row
 * (two or more parents, or one merged parent) takes its parents' work whole. A part of a split takes a share of its
 * parent's work, and two shares are separate only when they come from the same split row. So two rows overlap when
 * one claims a piece the other also claims, either whole or as a share, or when both hold shares of one piece from two
 * different splits of it (each split took that piece whole). The claims are kept in a tree of pieces so the check is
 * one walk of that tree. `counts` says which rows count: the server counts accepted rows, the review screen also
 * counts proposed ones. A row that comes from itself, or a lineage too large to check, is refused.
 */
export function overlappingCountedRows<T extends LineageRow>(lines: readonly T[], counts: (line: T) => boolean): { line: T; owner: T }[] {
  const byScope = new Map<string, T>();
  for (const line of lines) if (!byScope.has(line.scopeItemId)) byScope.set(line.scopeItemId, line);
  // A tree of pieces: node 0 is the root; a node's key is its parent node plus either an original row or (split, part).
  const nodeParent: number[] = [-1], nodeSplit: (string | null)[] = [null], nodeKey = new Map<string, number>();
  const child = (parent: number, split: string | null, id: string) => {
    const key = `${parent}|${split ?? ""}|${id}`;
    let node = nodeKey.get(key);
    if (node === undefined) { node = nodeParent.length; nodeParent.push(parent); nodeSplit.push(split); nodeKey.set(key, node); }
    return node;
  };
  const claims = new Map<string, number[]>(), state = new Map<string, 1 | 2>(), doubled = new Set<string>();
  let total = 0;
  let walked = 0;
  const budget = (steps: number) => { walked += steps; if (walked > MAX_LINEAGE_STEPS) throw new ReviewIncompleteError("This review's rows are too tangled to check; split or merge fewer rows"); };
  // Two pieces overlap when one lies inside the other, or when they part below a piece through two different splits
  // of it. Pieces from two parts of one split, or from two original rows, are separate.
  const parentsOverlap = (lists: number[][]): boolean => {
    const on = new Map<number, number>(), via = new Map<number, Map<string, number>>();
    const mark = <K,>(map: Map<K, number>, key: K, who: number) => { const was = map.get(key); if (was === undefined) map.set(key, who); else if (was !== who) map.set(key, -1); };
    for (let who = 0; who < lists.length; who++) for (const node of lists[who]!) {
      let steps = 0;
      for (let at = node; at > 0; at = nodeParent[at]!) {
        steps++;
        mark(on, at, who);
        const split = nodeSplit[at];
        if (split !== null) { const groups = via.get(nodeParent[at]!) ?? new Map<string, number>(); mark(groups, split!, who); via.set(nodeParent[at]!, groups); }
      }
      budget(steps);
    }
    for (let who = 0; who < lists.length; who++) for (const node of lists[who]!) { const at = on.get(node); if (at !== who) return true; }
    for (const groups of via.values()) {
      if (groups.size < 2) continue;
      const owners = new Set(groups.values());
      if (owners.has(-1) || owners.size > 1) return true;
    }
    return false;
  };
  const claimsOf = (start: T): number[] => {
    const stack: T[] = [start];
    while (stack.length) {
      const row = stack[stack.length - 1]!;
      if (state.get(row.scopeItemId) === 2) { stack.pop(); continue; }
      const parents = [...new Set(row.parentScopeItemIds)].map((id) => byScope.get(id)).filter((parent): parent is T => parent !== undefined);
      if (state.get(row.scopeItemId) !== 1) {
        state.set(row.scopeItemId, 1);
        for (const parent of parents) {
          const seen = state.get(parent.scopeItemId);
          if (seen === 1) throw new ReviewIncompleteError("A row cannot come from itself");
          if (seen === undefined) stack.push(parent);
        }
        continue;
      }
      let own: number[];
      if (!parents.length) own = [child(0, null, row.scopeItemId)];
      else if (parents.length === 1 && row.parentScopeItemIds.length === 1 && parents[0]!.disposition === "split") {
        own = claims.get(parents[0]!.scopeItemId)!.map((node) => child(node, parents[0]!.scopeItemId, row.scopeItemId));
      } else {
        // Pre-review of 279571ed1 P1-1: a combined row whose own parents already share work (P merged into R, R split,
        // and P again beside a part of R) counts that work twice by itself, and so does every row made from it.
        if (parents.some((parent) => doubled.has(parent.scopeItemId)) || parentsOverlap(parents.map((parent) => claims.get(parent.scopeItemId)!))) doubled.add(row.scopeItemId);
        // A combined row that takes a piece whole already holds every share of it, so its shares of that piece drop.
        const set = new Set(parents.flatMap((parent) => claims.get(parent.scopeItemId)!));
        own = [...set].filter((node) => { for (let up = nodeParent[node]!; up > 0; up = nodeParent[up]!) if (set.has(up)) return false; return true; });
      }
      if (parents.some((parent) => doubled.has(parent.scopeItemId))) doubled.add(row.scopeItemId);
      total += own.length;
      if (total > MAX_LINEAGE_CLAIMS) throw new ReviewIncompleteError("This review's rows are too tangled to check; split or merge fewer rows");
      claims.set(row.scopeItemId, own);
      state.set(row.scopeItemId, 2);
      stack.pop();
    }
    return claims.get(start.scopeItemId)!;
  };
  // Up to two different rows are enough to tell whether a set holds a row other than a given one.
  type Two = T[];
  const add = (into: Two, row: T) => { if (into.length < 2 && !into.includes(row)) into.push(row); };
  const other = (set: Two, not: T) => set.find((row) => row !== not);
  const owners = new Map<number, Two>();
  const counted = lines.filter(counts);
  // Rows that share a scopeItemId are one identity here: a repeated identity is the repository's conflict to report.
  for (const row of counted) for (const node of claimsOf(row)) { const set = owners.get(node) ?? []; add(set, byScope.get(row.scopeItemId)!); owners.set(node, set); }
  const found: { line: T; owner: T }[] = [], pairs = new Set<string>();
  const report = (line: T, owner: T) => { const key = `${line.scopeItemId}|${owner.scopeItemId}`; if (!pairs.has(key)) { pairs.add(key); found.push({ line, owner }); } };
  // A row that holds the same work twice by itself is reported against itself.
  for (const row of counted) if (doubled.has(row.scopeItemId)) report(byScope.get(row.scopeItemId)!, byScope.get(row.scopeItemId)!);
  // Children are always numbered after their parents, so one backward sweep sees every subtree before its root.
  const below: Two[] = nodeParent.map(() => []), groups: Map<string, Two>[] = nodeParent.map(() => new Map());
  for (let node = nodeParent.length - 1; node >= 1; node--) {
    const own = owners.get(node) ?? [];
    if (own.length === 2) report(own[1]!, own[0]!);
    const under: Two = [];
    for (const set of groups[node]!.values()) for (const row of set) add(under, row);
    for (const holder of own) { const row = other(under, holder); if (row) report(row, holder); }
    const splits = [...groups[node]!.values()];
    for (let i = 0; i < splits.length; i++) for (let j = i + 1; j < splits.length; j++) {
      for (const row of splits[i]!) { const two = other(splits[j]!, row); if (two) { report(row, two); break; } }
    }
    const all: Two = [];
    for (const row of own) add(all, row);
    for (const row of under) add(all, row);
    below[node] = all;
    const parent = nodeParent[node]!, group = nodeSplit[node] ?? `whole:${node}`;
    if (parent > 0) { const set = groups[parent]!.get(group) ?? []; for (const row of all) add(set, row); groups[parent]!.set(group, set); }
  }
  return found;
}

/**
 * A row that a merge, split or one room price replaced must not be confirmed beside the row that replaced it, and
 * two accepted rows must never hold the same work (pre-review 7309821189: one linear pass over the lineage).
 */
export function assertNoReplacedRowCounted(review: ProposalReview): void {
  const byScope = new Map(review.lines.map((line) => [line.scopeItemId, line] as const));
  // Every ancestor of an accepted row must be retired (merged, split or dismissed): memoised, so each row is read once.
  const live = new Map<string, boolean>();
  const liveAbove = (start: ProposalReview["lines"][number]): boolean => {
    const stack = [start], entered = new Set<string>();
    while (stack.length) {
      const row = stack[stack.length - 1]!;
      if (live.has(row.scopeItemId)) { stack.pop(); continue; }
      const parents = row.parentScopeItemIds.map((id) => byScope.get(id)).filter((parent) => parent !== undefined);
      if (!entered.has(row.scopeItemId)) {
        entered.add(row.scopeItemId);
        for (const parent of parents) {
          if (!live.has(parent.scopeItemId)) {
            if (entered.has(parent.scopeItemId)) throw new ReviewIncompleteError("A row cannot come from itself");
            stack.push(parent);
          }
        }
        continue;
      }
      live.set(row.scopeItemId, parents.some((parent) => parent.disposition === "accepted" || parent.disposition === "proposed" || live.get(parent.scopeItemId) === true));
      stack.pop();
    }
    return live.get(start.scopeItemId)!;
  };
  for (const line of review.lines) {
    if (line.disposition === "accepted" && liveAbove(line)) throw new ReviewIncompleteError("A replaced row cannot be confirmed beside the row that replaced it");
  }
  if (overlappingCountedRows(review.lines, (line) => line.disposition === "accepted").length) {
    throw new ReviewIncompleteError("A replaced row cannot be confirmed beside the row that replaced it");
  }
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
  assertNoReplacedRowCounted(review);
  if (!promoted.length) throw new ReviewIncompleteError("At least one scope line must be confirmed");
  for (const line of promoted) {
    if (line.quantity === null || line.unit === null) throw new ReviewIncompleteError("Confirmed scope needs quantity and unit before quoting");
    // A row that is a room's one price stays at quantity 1, or the fixed price would be multiplied (#1132 P1-5).
    if (line.priceBasis === "room_total" && !/^1(?:\.0{1,6})?$/u.test(line.quantity)) throw new ReviewIncompleteError("A room's one price stays at quantity 1");
    // #1132 review: a row whose price times quantity passes the quote limit is the builder's to fix, never a 503.
    if (line.unitPricePence !== null) {
      try { calculateNetLine(parseQuantity(line.quantity), money(line.unitPricePence)); }
      catch { throw new ReviewIncompleteError(`${line.description}: the price times the quantity is beyond the quote limit. Check both.`); }
    }
  }
  // SQ-29: a pre-filled bare amount the builder answered "no" to keeps its row blocked here too, not only on the screen.
  const unconfirmed = unconfirmedBareRows(review.lines, review.questions);
  if (unconfirmed.length) throw new ReviewIncompleteError(`Enter the price for ‘${unconfirmed[0]!.description.trim() || "Untitled line"}’: the £ figure was not confirmed`);
  // RT-FIX-24 repair 8 (P2): the review's lineage, after the per-line rules so their own messages come first.
  assertReviewLineage(review);
}
