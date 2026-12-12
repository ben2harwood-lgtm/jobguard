// SQ-29: shared by the review screen and the server's confirm, so a "no" cannot be confirmed through the API either.
// Q137 second pre-review P2: the readers pre-fill a bare spoken amount as pounds and ask "You said “six hundred” with
// no pounds. Is that £600 for “Fit the vanity unit”?". Unless the builder confirms it (or the answer says the same
// figure), the row keeps a blocker until its price is changed: a "no" never leaves the pre-filled £ on the quote.
import { money, parsePoundsToPence } from "./money.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";

// Review round 2 P1-3: the description runs to the final ”? ("for “Fit the “Heritage” vanity unit”?").
const ask = /^You said “[^”]*” with no pounds\. Is that £((?:\d{1,3}(?:,\d{3})+|\d+)) for “(.*)”\?$/su;
// A yes stands alone: the yes word, then punctuation or the end ("Correct it to £450" is not a yes).
const confirms = /^\s*(?:yes|yeah|yep|yup|y|correct|right|ok|okay|confirmed|that['’]?s (?:right|correct))\s*(?:[.!,;]|$)/iu;
const refuses = /(?<![\p{L}])(?:no|nope|nah|never|not|isn['’]?t|wasn['’]?t|don['’]?t|didn['’]?t|doesn['’]?t|won['’]?t|wrong|incorrect|change|make it|should be|instead|actually|rather)(?![\p{L}])|n['’]t(?![\p{L}])/iu;
// Review round 2 P1-2: a figure said back confirms only when nothing else is said with it but these words
// ("£600", "Yes, £600", "It's £600, correct"); "Don't use £600" or "I didn't say £600" never do.
const FIGURE_ONLY = /^(?:yes|yeah|yep|yup|correct|right|ok|okay|confirmed|that['’]?s|it['’]?s|is|please|thanks)$/iu;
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
  if (confirms.test(answer) && !figures.length) return true;
  return figures.length > 0 && (rest.match(/[\p{L}'’]+/gu) ?? []).every(word => FIGURE_ONLY.test(word));
}

type Row = { scopeItemId?: string; description: string; unitPricePence: number | null; disposition: string; parentScopeItemIds?: readonly string[]; quantity?: string | null };
/** A row's quantity x price the way the review's combine adds it up; null when it can't be worked out. */
const rowTotal = (row: Row): number | null => {
  if (row.unitPricePence === null) return null;
  try { const count = parseQuantity(row.quantity ?? "1"); return count.scaled <= 0n ? null : calculateNetLine(count, money(row.unitPricePence)).pence; }
  catch { return null; }
};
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
      // The rows carrying the asked figure: the asked row while it keeps it, and any row split or merged from a carrier
      // that keeps it too. Review round 2 P1-1: a combined row whose price is still its parts' sum carries it inside.
      const byId = new Map(lines.flatMap(line => line.scopeItemId ? [[line.scopeItemId, line] as const] : []));
      const carriers = new Set(lines.filter(line => line.scopeItemId && ids.has(line.scopeItemId) && line.unitPricePence === asked.pence).map(line => line.scopeItemId!));
      for (let grew = true; grew;) {
        grew = false;
        for (const line of lines) {
          const parents = line.parentScopeItemIds ?? [];
          if (!line.scopeItemId || carriers.has(line.scopeItemId) || !parents.some(parent => carriers.has(parent))) continue;
          const totals = parents.map(parent => byId.get(parent)).map(parent => parent ? rowTotal(parent) : null);
          const sum = parents.length > 1 && totals.every(total => total !== null) ? totals.reduce((all, total) => all! + total!, 0) : null;
          if (line.unitPricePence !== null && (line.unitPricePence === asked.pence || line.unitPricePence === sum)) { carriers.add(line.scopeItemId); grew = true; }
        }
      }
      found = lines.filter(line => live(line) && line.scopeItemId !== undefined && carriers.has(line.scopeItemId));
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
