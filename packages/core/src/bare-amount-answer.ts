// SQ-29: shared by the review screen and the server's confirm, so a "no" cannot be confirmed through the API either.
// Q137 second pre-review P2: the readers pre-fill a bare spoken amount as pounds and ask "You said “six hundred” with
// no pounds. Is that £600 for “Fit the vanity unit”?". Unless the builder presses the confirm button for it,
// the row keeps a blocker until its price is changed: no other answer leaves the pre-filled £ on the quote.
import { parsePoundsToPence } from "./money.js";

// Review round 2 P1-3: the description runs to the final ”? ("for “Fit the “Heritage” vanity unit”?").
// ONE-ITEM (Ben 23 Dec): a recording that is one item and one £ figure is pre-filled the same way and asks
// "You said “£280” for one item. Is that £280 for “Skip hire”?"; it is blocked and confirmed exactly like a bare amount.
const ask = /^You said “[^”]*” (?:with no pounds|for one item)\. Is that £((?:\d{1,3}(?:,\d{3})+|\d+)) for “(.*)”\?$/su;

const pence = (figure: string): number | null => { try { return parsePoundsToPence(figure.replace(/,/gu, "")); } catch { return null; } };

export type BareAmountAsk = { pence: number; description: string };
export function bareAmountAsk(question: string): BareAmountAsk | null {
  const match = ask.exec(question);
  const asked = match ? pence(match[1]!) : null;
  return match && asked !== null ? { pence: asked, description: match[2]! } : null;
}
/** The one answer that confirms a pre-filled bare amount: the review screen's "Yes, £600 is right" button writes it. */
export const bareAmountConfirmation = (pence: number) =>
  `Yes, £${(pence / 100).toFixed(pence % 100 ? 2 : 0).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")} is right`;
/**
 * Codex rounds 1-5, narrowed (coordinator, 12 Dec): no free-text reply counts as a yes. A pre-filled bare amount is
 * confirmed only by the explicit confirm button; otherwise the row stays blocked until its price is typed again.
 * Whatever the builder writes ("yes", "£600", "please correct £600") leaves the block in place. CW-02 LATER (b),
 * Ben's review 19 Dec: typing the button's exact words ("Yes, £600 is right") is not a press either, so the answer
 * must carry the button's own mark (confirmedBy "button") as well as its words.
 */
export function confirmsBareAmount(answer: string | null | undefined, asked: number, confirmedBy?: string | null): boolean {
  return confirmedBy === "button" && answer === bareAmountConfirmation(asked);
}

type Row = { scopeItemId?: string; description: string; unitPricePence: number | null; disposition: string; parentScopeItemIds?: readonly string[]; quantity?: string | null };
type Question = { question: string; answer: string | null; disposition: string; confirmedBy?: string | null | undefined };
/** The rows the readers first proposed, as captured: the server-held identity each question was asked about. */
export type ProposedRow = { scopeItemId: string; description: string; unitPricePence: number | null };
const live = (line: Row) => line.disposition !== "dismissed" && line.disposition !== "split" && line.disposition !== "merged";

/**
 * The live rows still carrying a pre-filled bare amount the builder did not confirm. With the proposed rows, a
 * question is tied to the captured row it was asked about (by its first description and price), and the block
 * follows that row and any row split or merged from it while it keeps the same £ figure; a renamed row cannot
 * escape it and an unrelated row at the same price is not caught. Without them (an older caller), the row is found
 * by its description, or as the only row at that price.
 */
export function unconfirmedBareRows<T extends Row>(lines: readonly T[], questions: readonly Question[], proposed?: readonly ProposedRow[]): T[] {
  const out: T[] = [];
  for (const question of questions) {
    const asked = bareAmountAsk(question.question);
    // An unanswered question already blocks the review; a confirmed one clears the row. A question carried to the
    // quote is not a yes, so the pre-filled £ stays blocked.
    if (!asked || question.disposition === "unresolved" || (question.disposition === "answered" && confirmsBareAmount(question.answer, asked.pence, question.confirmedBy))) continue;
    let found: T[];
    if (proposed) {
      const atPrice = proposed.filter(row => row.unitPricePence === asked.pence);
      // Review round 5 P1-2: the question quotes at most 300 characters of the description (capture-fixture-parser).
      const same = (row: ProposedRow) => row.description.trim().slice(0, 300).trim() === asked.description.trim();
      // Review round 4 P2-3: the question is tied to the captured row it names, at whatever price it was captured (an
      // unsure figure is captured with none). Only when no captured row has that name is the one row at that price used.
      const named = atPrice.filter(same), namedAny = proposed.filter(same);
      const ids = new Set((named.length ? named : namedAny.length ? namedAny : atPrice.length === 1 ? atPrice : []).map(row => row.scopeItemId));
      // Every row made from the asked row, whatever its price now: its splits, and anything combined from it.
      const lineage = new Set(ids);
      for (let grew = true; grew;) {
        grew = false;
        for (const line of lines) if (line.scopeItemId && !lineage.has(line.scopeItemId) && (line.parentScopeItemIds ?? []).some(parent => lineage.has(parent))) { lineage.add(line.scopeItemId); grew = true; }
      }
      // A row of that lineage carries the refused figure while it keeps it. Review rounds 3 and 4 P1-1: a combined row
      // (two or more parents) made from it carries it whatever any price says now, since a replaced row can still be
      // re-accepted, repriced or re-measured after the combine; it is dismissed and its rows priced again instead.
      found = lines.filter(line => live(line) && line.scopeItemId !== undefined && lineage.has(line.scopeItemId) && line.unitPricePence !== null
        && (line.unitPricePence === asked.pence || (line.parentScopeItemIds?.length ?? 0) > 1));
    } else {
      const priced = lines.filter(line => live(line) && line.unitPricePence === asked.pence);
      const named = priced.filter(line => line.description.trim() === asked.description.trim());
      found = named.length ? named : priced.length === 1 ? priced : [];
    }
    for (const line of found) if (!out.includes(line)) out.push(line);
  }
  return out;
}

/** The one refusal sentence the screen and the server both show. */
export const bareAmountRefusal = (line: { description: string; parentScopeItemIds?: readonly string[] }) => (line.parentScopeItemIds?.length ?? 0) > 1
  ? `Dismiss ‘${line.description.trim() || "Untitled line"}’, accept the rows inside it again and price them: a £ figure in it was not confirmed`
  : `Enter the price for ‘${line.description.trim() || "Untitled line"}’: the £ figure was not confirmed`;

/** The lengths the readers cut a row's name to when they quote it in a question. */
const QUESTION_NAME_CUTS = [160, 200] as const;
export type BareAmountBatchItem<T> = { questionId: string; pence: number; line: T };
/**
 * CW-02 (Ben 18 Dec): the rows one "Yes, all these prices are right" may confirm. Each is a live row still at the
 * £ figure the reader pre-filled from the builder's own words, tied to exactly one bare-amount question still waiting
 * with no reply, and with no other open or carried question naming it (an allowance question keeps it out whatever its
 * answer). The button
 * writes the same answer as each row's own confirm, so the server checks every row exactly as before.
 */
export function bareAmountBatch<T extends Row, Q extends Question & { id: string }>(lines: readonly T[], questions: readonly Q[], proposed?: readonly ProposedRow[]): BareAmountBatchItem<T>[] {
  const items: BareAmountBatchItem<T>[] = [];
  for (const question of questions) {
    const asked = bareAmountAsk(question.question);
    // Only a question still waiting with no reply: a typed answer ("No, it's £350") or one carried to the quote is the
    // builder's own choice and is never overwritten by the one yes.
    if (!asked || question.disposition !== "unresolved" || question.answer?.trim()) continue;
    // The row this question is tied to, as the block itself finds it. Exactly one, still at the pre-filled figure and
    // not combined: anything else stays with its own confirm.
    const tied = unconfirmedBareRows(lines, [{ question: question.question, answer: null, disposition: "answered" }], proposed);
    if (tied.length !== 1) continue;
    const line = tied[0]!;
    if (line.unitPricePence !== asked.pence || (line.parentScopeItemIds?.length ?? 0) > 1) continue;
    // The row's names as questions quote them, including the cuts the readers use: 160 characters for the allowance
    // question, 200 for the quantity and each-or-all questions (Ben's review 19 Dec).
    const names = [...new Set([line.description.trim(), asked.description.trim()].filter(Boolean).flatMap(name => [name, ...QUESTION_NAME_CUTS.map(cut => name.slice(0, cut))]))].map(name => `“${name}”`);
    // Another question naming the row keeps it out while it is open or carried; an allowance, estimate or range
    // question keeps it out whatever its answer.
    const otherOpen = questions.some(other => other !== question && names.some(name => other.question.includes(name))
      && (other.disposition !== "answered" || other.question.includes("That is an allowance, estimate or range")));
    if (otherOpen || items.some(item => item.line === line)) continue;
    items.push({ questionId: question.id, pence: asked.pence, line });
  }
  return items;
}
