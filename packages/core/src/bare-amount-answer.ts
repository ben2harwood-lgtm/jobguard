// SQ-29: shared by the review screen and the server's confirm (assertReviewConfirmable), so a "no" cannot be
// confirmed through the API either. Q137 second pre-review P2: the readers pre-fill a bare spoken amount as pounds and ask "You said “six hundred” with
// no pounds. Is that £600 for “Fit the vanity unit”?". Unless the builder confirms it (or the answer says the same
// figure), the row keeps a blocker until its price is changed: a "no" never leaves the pre-filled £ on the quote.
const ask = /^You said “[^”]*” with no pounds\. Is that £([\d,]+) for “([^”]*)”\?$/u;
const confirms = /^\s*(?:yes|yeah|yep|yup|y|correct|right|ok|okay|confirmed|that['’]?s right)(?![\p{L}])/iu;

export type BareAmountAsk = { pence: number; description: string };
export function bareAmountAsk(question: string): BareAmountAsk | null {
  const match = ask.exec(question);
  return match ? { pence: Number(match[1]!.replace(/,/gu, "")) * 100, description: match[2]! } : null;
}
/** True when the answer confirms the pre-filled figure: a yes, or the same £ figure said back. */
export function confirmsBareAmount(answer: string | null | undefined, pence: number): boolean {
  // Any no/not word refuses, whichever way the figure is said ("No, not £600", "£600? No.").
  if (!answer?.trim() || /(?<![\p{L}])(?:no|nope|nah|never|not|isn['’]?t|wasn['’]?t|wrong|incorrect)(?![\p{L}])/iu.test(answer)) return false;
  if (confirms.test(answer)) return true;
  const said = [...answer.matchAll(/£\s*([\d,]+(?:\.\d{1,2})?)/gu)].map(match => Math.round(Number(match[1]!.replace(/,/gu, "")) * 100));
  return said.length === 1 && said[0] === pence;
}
type Row = { description: string; unitPricePence: number | null; disposition: string };
/** The rows still carrying a pre-filled bare amount the builder did not confirm. */
export function unconfirmedBareRows<T extends Row>(lines: readonly T[], questions: readonly { question: string; answer: string | null; disposition: string }[]): T[] {
  const out: T[] = [];
  for (const question of questions) {
    const asked = bareAmountAsk(question.question);
    // An unanswered question already blocks the review; a confirmed one clears the row.
    if (!asked || question.disposition !== "answered" || confirmsBareAmount(question.answer, asked.pence)) continue;
    const priced = lines.filter(line => line.disposition !== "dismissed" && line.unitPricePence === asked.pence);
    const named = priced.filter(line => line.description.trim() === asked.description.trim());
    for (const line of named.length ? named : priced.length === 1 ? priced : []) if (!out.includes(line)) out.push(line);
  }
  return out;
}
