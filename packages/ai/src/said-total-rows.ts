// XM-2 (8 Dec cross-model stress test, SQ-ST-07): a total said over other work ("Total for the kitchen fit is £690",
// "Both bedrooms together £1,160", "the whole thing's £500", "that's £450 for the two") was saved as its own row,
// double counting the rows it adds up. Such a row's price is opened with one question; a price is never set here.
// The words looked at are the price's own stretch of its sentence (bounded by other money and "so / then / and",
// at most WINDOW characters each side); words after the price count only when no more money follows in the sentence.
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const STOP = /[.!?;\n]/u, WINDOW = 240, LEAD_WORDS = 8;
const CLOSER = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:all\s+in|all\s+told|in\s+total|altogether|total)(?![\p{L}])[\s,]*(?:(?:erm|um|uh|er)(?![\p{L}])[\s,]*)?/iu;
const MONEY = /£\s?\d[\d,.]*|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}])/giu;
const NEXT = /(?<![\p{L}'’])(?:so|then|and|but|also|plus|now|next)(?![\p{L}])/giu;
/** Total words before the price: "total" ("Total for the kitchen fit is", "the bathroom total is", "a total of"), "all in",
 * "altogether", "in all", "comes to", "adds up to", "together" as a sum ("Together £440", "both bedrooms together",
 * "the service together is"), or "whole" opening its clause ("Whole bathroom £837", "the whole thing's £500"). */
const LEAD = /(?<![\p{L}])(?:(?:grand\s+)?total|all\s+in|all\s+told|altogether|in\s+all(?=\s*(?:[,:;.!?–—-]|$))|comes?\s+to|came\s+to|adds?\s+up\s+to|(?:both|all|them|those|the\s+two|everything)\s+(?:\p{L}+\s+){0,2}together(?=[\s,]*(?:(?:is|comes\s+to|makes|that['’]s|it['’]s|would\s+be|will\s+be)[\s,]*)?$)|(?<!(?:put|get|got|glue|screw|bolt|join|stick|fix)(?:\s+\S+){0,3}\s)together(?=\s+(?:is|comes|makes|that['’]s|it['’]s|\W*$)))(?![\p{L}])|^[\s,:-]*(?:(?:so|and|then|the|yeah|ok(?:ay)?)[\s,]+)*(?:together|whole\s+(?!(?:skim|fit|paint|tile|hang|lay|plaster|strip|seal|fix|replace|put|clean|sand|render|box|board|rewire|repaint)(?![\p{L}]))\p{L}+)(?![\p{L}])/iu;
/** A summary said after the price ("yeah that's £450 for the two", "so that's £1,200 all in"): only after "that's". */
const SUMMARY = /(?<![\p{L}])(?:that['’]s|that\s+is|which\s+is|making|makes)\s*$/iu;
const TAIL = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:for\s+the\s+(?:two|lot|both|three|whole\s+thing)|all\s+in|all\s+told|in\s+total|altogether|total|for\s+both|for\s+everything)(?![\p{L}])/iu;

/** Is the price at `price` said as a total over other work rather than as one piece of work? */
export function saidAsTotal(text: string, price: Span): boolean {
  let start = price.start;
  while (start > 0 && price.start - start < WINDOW && !STOP.test(text[start - 1]!)) start--;
  let end = price.end;
  while (end < text.length && end - price.end < WINDOW && !STOP.test(text[end]!)) end++;
  const sentence = text.slice(start, end), at = price.start - start, after = price.end - start;
  let from = 0, moneyAfter = false, moneyEnd = -1;
  for (const found of sentence.matchAll(MONEY)) {
    const i = found.index!;
    if (i + found[0].length <= at) moneyEnd = from = Math.max(from, i + found[0].length); else if (i >= after) moneyAfter = true;
  }
  for (const found of sentence.matchAll(NEXT)) { const i = found.index!; if (i + found[0].length <= at) from = Math.max(from, i + found[0].length); }
  // Words that close the price said just before ("£135 total", "£1,950 all in") belong to it, not to this one.
  let lead = sentence.slice(from, at);
  if (from === moneyEnd) lead = lead.replace(CLOSER, "");
  // Only the words just before the price ("Total for the kitchen fit is", "Both bedrooms together"): in a long run-on
  // stretch a cue said several pieces of work earlier is about that work. A cut-down lead no longer starts its clause.
  const words = lead.trim().split(/\s+/u);
  if (words.length > LEAD_WORDS) lead = `… ${words.slice(-LEAD_WORDS).join(" ")} `;
  return LEAD.test(lead) || !moneyAfter && SUMMARY.test(lead) && TAIL.test(sentence.slice(after));
}
/** A total covers other work only when that work is priced in the same note: priced before it ("…£260. landing ceiling £190.
 * yeah that's £450 for the two"), or itemised straight after it ("total is £2,600. That's the units fit, £900, …"). A
 * total said first with nothing priced before it is the job's own price ("the whole lot comes to £4,200", "labour and
 * adhesive together £310") and stays. */
const PARTS_AFTER = /^[^.!?;\n]*[.!?;\n]?\s*(?:that['’]s|that\s+is|which\s+is|made\s+up\s+of)(?![\p{L}])(?:(?!deposit)[^.!?\n]){0,60}?(?:£\s?\d|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}]))/iu;
function coversPricedWork(text: string, price: Span, firstMoney: number): boolean {
  return firstMoney >= 0 && firstMoney < price.start || PARTS_AFTER.test(text.slice(price.end, price.end + 300));
}
const firstMoneyAt = (text: string) => { MONEY.lastIndex = 0; const found = MONEY.exec(text); MONEY.lastIndex = 0; return found ? found.index : -1; };
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
export const saidTotalQuestion = (said: string) =>
  `Is “${said.trim().slice(0, 120)}” a total for the work said with it, not one more piece of work? It is not saved as its own row; confirm the prices it covers.`;
const opened = { value: null, provenance: { kind: "defaulted" as const, note: "Said as a total over other work" } };
const CUE = /total|all in|all told|together|altogether|in all|come|came|adds? up|whole|for the (?:two|lot|three)|for both|for everything/iu;

/** Capture reader: opens a row whose price was said as a total over other work, when the note has other work. */
export function openSaidTotalProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!CUE.test(text)) return proposal;
  const firstMoney = firstMoneyAt(text);
  let questions: JobRecordProposal["questions"] | null = null;
  const lines = proposal.lines.map(line => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsTotal(text, price) || !coversPricedWork(text, price, firstMoney)) return line;
    (questions ??= [...proposal.questions]).push({ question: { value: saidTotalQuestion(text.slice(price.start, price.end)), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    return { ...line, unitPricePence: opened } as typeof line;
  });
  return questions ? { ...proposal, lines, questions } : proposal;
}

/** Reader A: the same for its lines. */
export function openSaidTotalUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!CUE.test(text)) return understanding;
  const firstMoney = firstMoneyAt(text);
  let questions: T["questions"] | null = null;
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsTotal(text, price) || !coversPricedWork(text, price, firstMoney)) return line;
    questions ??= [...understanding.questions];
    if (questions.length < 200) questions.push({ text: saidTotalQuestion(text.slice(price.start, price.end)), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened };
  });
  return questions ? { ...understanding, lines, questions } : understanding;
}
