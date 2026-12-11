// SQ-29: shared by the review screen and the server's confirm, so a "no" cannot be confirmed through the API either.
// Q137 second pre-review P2: the readers pre-fill a bare spoken amount as pounds and ask "You said “six hundred” with
// no pounds. Is that £600 for “Fit the vanity unit”?". Unless the builder confirms it (or the answer says the same
// figure), the row keeps a blocker until its price is changed: a "no" never leaves the pre-filled £ on the quote.
import { parsePoundsToPence } from "./money.js";

const ask = /^You said “[^”]*” with no pounds\. Is that £((?:\d{1,3}(?:,\d{3})+|\d+)) for “([^”]*)”\?$/u;
// A yes stands alone: the yes word, then punctuation or the end ("Correct it to £450" is not a yes).
const confirms = /^\s*(?:yes|yeah|yep|yup|y|correct|right|ok|okay|confirmed|that['’]?s (?:right|correct))\s*(?:[.!,;]|$)/iu;
const refuses = /(?<![\p{L}])(?:no|nope|nah|never|not|isn['’]?t|wasn['’]?t|wrong|incorrect|change|make it|should be|instead|actually|rather)(?![\p{L}])/iu;
// A £ figure with well-formed thousands groups; anything else after a £ is a figure this rule cannot read.
const pounds = /£\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?![\d,.]*\d)/gu;

const pence = (figure: string): number | null => { try { return parsePoundsToPence(figure.replace(/,/gu, "")); } catch { return null; } };

export type BareAmountAsk = { pence: number; description: string };
export function bareAmountAsk(question: string): BareAmountAsk | null {
  const match = ask.exec(question);
  const asked = match ? pence(match[1]!) : null;
  return match && asked !== null ? { pence: asked, description: match[2]! } : null;
}
/**
 * True when the answer confirms the pre-filled figure: a plain yes, or the same £ figure said back. Any no or
 * correction word, any other figure (with or without £) or a £ the rule cannot read refuses.
 */
export function confirmsBareAmount(answer: string | null | undefined, asked: number): boolean {
  if (!answer?.trim() || refuses.test(answer)) return false;
  const figures = [...answer.matchAll(pounds)].map(match => pence(match[1]!));
  if (figures.some(figure => figure !== asked)) return false;
  // Every £ must be one read above, and no other number may stand in the answer (a "yes, 450" is not a yes to £600).
  const rest = answer.replace(pounds, " ");
  if (rest.includes("£") || /\d/u.test(rest)) return false;
  return figures.length > 0 || confirms.test(answer);
}

type Row = { scopeItemId?: string; description: string; unitPricePence: number | null; disposition: string; parentScopeItemIds?: readonly string[] };
type Question = { question: string; answer: string | null; disposition: string };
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
    if (!asked || question.disposition === "unresolved" || (question.disposition === "answered" && confirmsBareAmount(question.answer, asked.pence))) continue;
    let found: T[];
    if (proposed) {
      const atPrice = proposed.filter(row => row.unitPricePence === asked.pence);
      const named = atPrice.filter(row => row.description.trim() === asked.description.trim());
      const ids = new Set((named.length ? named : atPrice).map(row => row.scopeItemId));
      // Rows split or merged from the asked row, at any depth.
      for (let grew = true; grew;) {
        grew = false;
        for (const line of lines) if (line.scopeItemId && !ids.has(line.scopeItemId) && line.parentScopeItemIds?.some(parent => ids.has(parent))) { ids.add(line.scopeItemId); grew = true; }
      }
      found = lines.filter(line => live(line) && line.unitPricePence === asked.pence && line.scopeItemId !== undefined && ids.has(line.scopeItemId));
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
export const bareAmountRefusal = (line: { description: string }) => `Enter the price for ‘${line.description.trim() || "Untitled line"}’: the £ figure was not confirmed`;
