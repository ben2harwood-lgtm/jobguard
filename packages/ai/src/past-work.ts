// XM-3 (8 Dec cross-model stress test, SQ-ST-07): work the builder says was already done or already charged ("Boiler
// service was done in January, £110", "Masking tape I already charged, £12", "Fixed the tap last week for £25") is not
// part of this quote. Its price is opened with one question: the row stays so the builder can add it back if it does
// belong. A price is only ever opened here, never set or changed. The words looked at are the price's own stretch of
// its sentence: from the sentence start (or the money said before it) to the price, plus what follows the price up to
// the next money or the sentence end ("…two hundred quid, already invoiced").
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const W = (body: string) => new RegExp(String.raw`(?<![\p{L}'’])(?:${body})(?![\p{L}])`, "iu");
/** Round 5 narrowing (coordinator, 12 Dec): any past-work or billing word in a price's sentence (or its written ITEM row)
 * opens every price there. No word order, negation or boundary is read: "hasn't been invoiced" asks too. Only comparisons
 * ("done just like the hall", "same as last time") are not past work. */
const CUE = W(String.raw`already|done(?!\s+(?:just\s+)?(?:like|the\s+same))|did|invoiced|billed|paid|charged|finished|completed|settled(?:\s+up)?|sorted|cash\s+in\s+hand|not\s+part\s+of\s+this|(?:i|we)(?:['’]ve|\s+have|\s+had)?\s+(?:already\s+)?(?:\p{L}+(?<!e)ed|did|put|ran|laid|hung|took|made|built)|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|last\s+(?:week|month|year|spring|summer|autumn|winter|night|weekend|visit|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?<!(?:as|than)\s)last\s+time|yesterday|earlier|the\s+other\s+day|this\s+morning`);
const ITEM_LINE = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}]*ITEM:/u;
const STOP = /[.!?;\n]/u, WINDOW = 240,
  // A decimal point ("12.5 square metres") does not end the sentence.
  stopAt = (text: string, i: number) => STOP.test(text[i]!) && !(text[i] === "." && /\d/u.test(text[i - 1] ?? "") && /\d/u.test(text[i + 1] ?? ""));
/** Is the price at `price` in a sentence (at most WINDOW characters each side) or ITEM row that speaks of past work? */
export function saidAsPastWork(text: string, price: Span): boolean {
  const lineStart = text.lastIndexOf("\n", price.start - 1) + 1, lineStop = text.indexOf("\n", price.end);
  const line = text.slice(lineStart, lineStop < 0 ? text.length : lineStop);
  if (ITEM_LINE.test(line)) return CUE.test(line.replace(/(?<![\p{L}])(?:ITEM|NOTE):/gu, " "));
  let start = price.start;
  while (start > 0 && price.start - start < WINDOW && !stopAt(text, start - 1)) start--;
  let end = price.end;
  while (end < text.length && end - price.end < WINDOW && !stopAt(text, end)) end++;
  return CUE.test(text.slice(start, end));
}
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
/** Round 2 P3-7: never ends on half a surrogate pair (jsonb refuses one), as capture-fixture-parser's excerpts. */
const clip = (value: string, max: number) => { const cut = value.trim().slice(0, max); return /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut; };
/** Review P2-7: the question quotes the amount it holds open and where it was said, so every opened figure is still
 * accounted for. */
export const pastWorkQuestion = (description: string, text: string, price: Span) =>
  `Was any of “${clip(description, 120)}” already done or charged? Its price “${clip(text.slice(price.start, price.end), 40)}” (source characters ${price.start + 1}-${price.end}) is left open until you say; add it back if it belongs.`;
const totalQuestion = (text: string, total: Span) =>
  `The whole-job price “${clip(text.slice(total.start, total.end), 40)}” (source characters ${total.start + 1}-${total.end}) no longer matches the rows once a price is left open. What is the right total?`;
const opened = () => ({ value: null, provenance: { kind: "defaulted" as const, note: "Said as work already done or charged" } });
/** Every word the check can open on (review P1-1: "I've charged that" has no "already"). */
const PAST_CUE = /(?:i|we)(?:['’]ve|\s+have|\s+had)?\s|january|february|march|april|may|june|july|august|september|october|november|december|already|done|did|invoiced|charged|billed|settled|paid|finished|completed|cash in hand|sorted|part of this|last|yesterday|earlier|other day|morning/iu;

/** Capture reader: opens each row whose price was said as past or already-charged work, with one question each. */
// Round 5 P2-5: `said` is the proposal before unsure figures opened theirs, so its citations are still in place.
export function openPastWorkProposal(text: string, proposal: JobRecordProposal, said: JobRecordProposal = proposal): JobRecordProposal {
  const cited = said.lines.length === proposal.lines.length ? said.lines : proposal.lines;
  if (!PAST_CUE.test(text)) return proposal;
  const questions = [...proposal.questions];
  let changed = false;
  const ask = (description: string, price: Span) => { changed = true; questions.push({ question: { value: pastWorkQuestion(description, text, price), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } }); };
  const lines = proposal.lines.map((line, index) => {
    const price = cited[index]!.unitPricePence.value === null ? null : spanOf(cited[index]!.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    ask(line.description.value, price);
    return { ...line, unitPricePence: opened() } as typeof line;
  });
  // Review P2-5: a whole-job total said as past work is asked like a row, and a stated total no longer reconciles once
  // a row's price is opened. Either way it is dropped (it is metadata only, never a row).
  const { wholeJobPrice, ...rest } = proposal;
  const total = wholeJobPrice ? spanOf(wholeJobPrice) : null;
  if (total && saidAsPastWork(text, total)) ask("the whole job", total);
  // Round 2 P2-5: a total that no longer matches its rows is asked about, citing where it was said.
  else if (total && changed) questions.push({ question: { value: totalQuestion(text, total), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
  if (!changed) return proposal;
  return { ...rest, lines, questions } as JobRecordProposal;
}

/** Reader A: the same for its lines. */
export function openPastWorkUnderstanding<T extends JobUnderstanding>(text: string, understanding: T, said: JobUnderstanding = understanding): T {
  const cited = said.lines.length === understanding.lines.length ? said.lines : understanding.lines;
  if (!PAST_CUE.test(text)) return understanding;
  const questions: T["questions"] = [...understanding.questions];
  let changed = false, opens = false;
  const ask = (item: T["questions"][number]) => { changed = true; if (questions.length < 200) questions.push(item); };
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = cited[lineIndex]!.unitPricePence.value === null ? null : spanOf(cited[lineIndex]!.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    opens = true; ask({ text: pastWorkQuestion(line.description.value, text, price), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened() };
  });
  // Review P2-5: a room price or whole-job price said as past work ("Bathroom all in £500, already invoiced") is
  // dropped and asked like a row; a whole-job total no longer reconciles once any row is opened, so it goes too.
  const openedAreas = new Set(understanding.lines.filter((line, index) => lines[index] !== line).map(line => line.areaKey));
  const areaPrices = understanding.areaPrices.filter(price => {
    // Round 3 P2-7: a room price over a row just opened no longer matches its rows, so it is asked, never offered.
    if (!saidAsPastWork(text, price.provenance.span)) {
      if (!openedAreas.has(price.areaKey)) return true;
      ask({ text: totalQuestion(text, price.provenance.span).replace("The whole-job price", "The room price"), areaKey: price.areaKey });
      return false;
    }
    ask({ text: pastWorkQuestion(understanding.areas.find(area => area.key === price.areaKey)?.name.value ?? "this room", text, price.provenance.span), areaKey: price.areaKey });
    // Round 4 P2-7: a whole-job total over a room price just dropped no longer stands either.
    opens = true;
    return false;
  });
  const total = understanding.wholeJobPrice;
  const pastTotal = !!total && saidAsPastWork(text, total.provenance.span);
  if (pastTotal) ask({ text: pastWorkQuestion("the whole job", text, total!.provenance.span) });
  else if (total && opens) ask({ text: totalQuestion(text, total.provenance.span) });
  if (!changed) return understanding;
  return { ...understanding, lines, areaPrices, wholeJobPrice: total && !pastTotal && !opens ? total : null, questions };
}
