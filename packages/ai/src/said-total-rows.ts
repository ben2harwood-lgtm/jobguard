// XM-2 (8 Dec cross-model stress test, SQ-ST-07): a total said over other work ("Total for the kitchen fit is £690",
// "Both bedrooms together £1,160", "the whole thing's £500", "that's £450 for the two") was saved as its own row,
// double counting the rows it adds up. Such a row's price is opened with one question; a price is never set here.
// The words looked at are the price's own stretch of its sentence (bounded by other money and "so / then / and",
// at most WINDOW characters each side); words after the price count only when no more money follows in the sentence.
import { type JobRecordProposal, type JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const STOP = /[.!?;\n]/u, WINDOW = 240, LEAD_WORDS = 8;
const CLOSER = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:all\s+in|all\s+told|in\s+total|altogether|total)(?![\p{L}])[\s,]*(?:(?:erm|um|uh|er)(?![\p{L}])[\s,]*)?/iu;
const MONEY = /£\s?\d[\d,.]*|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}])/giu;
const NEXT = /(?<![\p{L}'’])(?:so|then|and|but|also|plus|now|next)(?![\p{L}])/giu;
/** Total words before the price: "total" ("Total for the kitchen fit is", "the bathroom total is", "a total of"), "all in",
 * "altogether", "in all", "comes to", "adds up to", "together" as a sum ("Together £440", "both bedrooms together",
 * "the service together is"), or "whole" opening its clause ("Whole bathroom £837", "the whole thing's £500"). */
const LEAD = /(?<![\p{L}])(?:(?:grand\s+)?total|all\s+in|altogether|comes?\s+to|came\s+to|adds?\s+up\s+to|(?:both|all|them|those|the\s+two|everything)\s+(?:\p{L}+\s+){0,2}together(?=[\s,]*(?:(?:is|comes\s+to|makes|that['’]s|it['’]s|would\s+be|will\s+be)[\s,]*)?$))(?![\p{L}])|^[\s,:-]*(?:(?:so|and|then|the|yeah|ok(?:ay)?)[\s,]+)*whole\s+(?:thing|lot|job)(?![\p{L}])/iu;
/** Weaker words that also open a single piece of work ("Rewire, all told, £3,200", "Hall and stairs together £550",
 * "Whole kitchen £8,000"): a total only when its figure is the sum of the rows priced just before it. */
const WEAK_LEAD = /(?<![\p{L}])(?:all\s+told|in\s+all(?=\s*(?:[,:;.!?–—-]|$))|(?<!(?:put|get|got|glue|screw|bolt|join|stick|fix)(?:\s+\S+){0,3}\s)together(?:\s+for)?(?=[\s,:;–—-]+(?:is|comes|makes|that['’]s|it['’]s)|\W*$))(?![\p{L}])|^[\s,:-]*(?:(?:so|and|then|the|yeah|ok(?:ay)?)[\s,]+)*(?:together|whole\s+(?!(?:skim|fit|paint|tile|hang|lay|plaster|strip|seal|fix|replace|put|clean|sand|render|box|board|rewire|repaint)(?![\p{L}]))\p{L}+)(?![\p{L}])/iu;
/** A summary said after the price ("yeah that's £450 for the two", "so that's £1,200 all in"): only after "that's". */
const SUMMARY = /(?<![\p{L}])(?:that['’]s|that\s+is|which\s+is|making|makes)\s*$/iu;
const RATE_BEFORE = /(?<![\p{L}])(?:at|@)\s*$/iu;
const RATE_AFTER = /^\s*(?:(?:pounds?|quid)\s+)?(?:per|each|an?\s+(?:square\s+)?(?:metre|meter|m2|m²|hour|day|roll|sheet|door|window|unit|item|length|tile|bag|tonne|ton|week))(?![\p{L}])/iu;
const BARE_CLOSED = /(?:all\s+in|all\s+told|in\s+total|altogether|total)\s+\d[\d,.]*(?![\d])|(?<![\p{L}\d])\d[\d,.]*\s+(?:(?:pounds?|quid)\s+)?(?:all\s+in|all\s+told|in\s+total|altogether|total)(?![\p{L}])/giu;
const TAIL = /^[\s,]*(?:(?:pounds?|quid)\s+)?(?:for\s+the\s+(?:two|lot|both|three|whole\s+thing)|all\s+in|all\s+told|in\s+total|altogether|total|for\s+both|for\s+everything)(?![\p{L}])/iu;

/** Is the price at `price` said as a total over other work rather than as one piece of work? 2 = said as a total,
 * 1 = said with weaker words that need the earlier rows to add up to it, 0 = one piece of work. */
export function saidAsTotal(text: string, price: Span): 0 | 1 | 2 {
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
  // A bare figure closed by total words ("the WC all in 1100 office fit shelving for 300"): those words are that figure's.
  const closed = [...lead.matchAll(BARE_CLOSED)].at(-1);
  if (closed) lead = lead.slice(closed.index + closed[0].length);
  // Only the words just before the price ("Total for the kitchen fit is", "Both bedrooms together"): in a long run-on
  // stretch a cue said several pieces of work earlier is about that work. A cut-down lead no longer starts its clause.
  const words = lead.trim().split(/\s+/u);
  if (words.length > LEAD_WORDS) lead = `… ${words.slice(-LEAD_WORDS).join(" ")} `;
  // Round 5 P2-5: a rate ("a total of 12 square metres at £40", "£40 per square metre") is never a total.
  if (RATE_BEFORE.test(lead) || RATE_AFTER.test(sentence.slice(after))) return 0;
  if (LEAD.test(lead) || !moneyAfter && SUMMARY.test(lead) && TAIL.test(sentence.slice(after))) return 2;
  return WEAK_LEAD.test(lead) ? 1 : 0;
}
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
export const saidTotalQuestion = (said: string) =>
  `Is “${said.trim().slice(0, 120)}” a total for the work said with it, or a separate job? Its price is left open until you say; nothing is removed.`;
// Review P2-6: a fresh object for every opened row, so a caller changing one result never changes another.
const opened = () => ({ value: null, provenance: { kind: "defaulted" as const, note: "Said as a total over other work" } });
type PricedLine = { description: { value: string }; unitPricePence: Cited & { value: number | null }; quantity?: { value: string | null }; priceBasis?: string };
/** Review P2-4: a written "JOB:" / "ITEM:" line is the builder's own structure, checked by its own reconciliation; its
 * prices are never opened here and never count as spoken work. */
// Round 3 P1-4: only the parser's own records (upper-case "JOB:" / "ITEM:" starting the line); "Job: Redecoration" is speech.
const STRUCTURED = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*(?:JOB|ITEM):/u;
const structured = (text: string, at: number) => STRUCTURED.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at + 1));
type Reading = "keep" | "open";
/**
 * Each priced row's reading. Round 5 narrowing (coordinator, 12 Dec): a row said with total words ("Together £550",
 * "Whole bathroom £750", "the whole lot comes to £4,200") in a note with any other row is never deleted or merged
 * and never kept priced: its price is opened and one question asks whether it is the total of the other lines or a
 * separate job, whatever the figures add up to. The builder's answer decides; nothing is worked out from the sums.
 */
function readings(text: string, lines: readonly PricedLine[]): Reading[] {
  const items = lines.flatMap((line, index) => {
    const span = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    return span && !structured(text, span.start) ? [{ index, span }] : [];
  });
  const out: Reading[] = lines.map(() => "keep");
  // Other work: any other row, priced or still open (a bare spoken price may be open already).
  if (lines.length < 2) return out;
  for (const item of items) if (saidAsTotal(text, item.span)) out[item.index] = "open";
  return out;
}
const CUE = /total|all in|all told|together|altogether|in all|come|came|adds? up|whole|for the (?:two|lot|three)|for both|for everything/iu;

/** Capture reader: opens a row whose price was said as a total, when the note has other priced work. */
export function openSaidTotalProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!CUE.test(text)) return proposal;
  const read = readings(text, proposal.lines);
  let questions: JobRecordProposal["questions"] | null = null;
  const lines = proposal.lines.map((line, index) => {
    if (read[index] === "keep") return line;
    const price = spanOf(line.unitPricePence)!;
    (questions ??= [...proposal.questions]).push({ question: { value: saidTotalQuestion(text.slice(price.start, price.end)), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    return { ...line, unitPricePence: opened() };
  });
  return questions ? { ...proposal, lines, questions } : proposal;
}

/** Reader A: the same for its lines. Every row stays where it is, so its other questions keep their line numbers. */
export function openSaidTotalUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!CUE.test(text)) return understanding;
  const reads = readings(text, understanding.lines);
  const asks: T["questions"] = [];
  const lines = understanding.lines.map((line, lineIndex) => {
    if (reads[lineIndex] === "keep") return line;
    const price = spanOf(line.unitPricePence)!;
    asks.push({ text: saidTotalQuestion(text.slice(price.start, price.end)), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened() };
  });
  if (!asks.length) return understanding;
  return { ...understanding, lines, questions: [...understanding.questions, ...asks].slice(0, 200) };
}
