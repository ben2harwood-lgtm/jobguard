// XM-7 (8 Dec cross-model stress test): a job priced only by reference to another ("the spare room is the same labour
// price", "the hall ceiling, a third of that", "front bedroom same, back bedroom double", "the ensuite is half the size
// so half the price") was folded into the row before it, so its work vanished and the quote total looked complete.
// Each such clause now gets its own open row and a question. The reader never works out the figure: "same", "half"
// and "a third of that" can point at a labour part, a rate or a total, so the builder confirms it.
import type { JobRecordProposal } from "@jobguard/core";
import { amounts } from "./capture-fixture-parser.js";
import { roomPart } from "./room-words.js";

type Line = JobRecordProposal["lines"][number];
type Span = { sourceId: string; sourceVersion: number; start: number; end: number };

const MAX_ROWS = 20, MAX_CLAUSE = 200;
// Clause edges: sentence ends, commas, semicolons, dashes and the joining words a spoken list uses.
const edge = /[.;!?\n]+|,|\s[-–—]\s|\s(?:and|then|but|plus)\s/giu;
const sentenceEnd = /^[.;!?\n]/u;
// A price given only by reference to another price. "Same" or "double" alone counts only as the clause's last word
// ("front bedroom same"), so "same tiles" or "double socket" never match.
const relative = new RegExp([
  String.raw`\b(?:the\s+)?same\s+(?:labour\s+|labor\s+)?(?:price|money|rate|cost|amount|charge|again)\b`,
  String.raw`\bsame\s+as\s+(?:that|the\s+\p{L}+(?:\s+one)?)\b`,
  String.raw`\b(?:half|(?:a|one)\s+(?:third|quarter))\s+(?:of\s+)?(?:that|the\s+(?:\p{L}+\s+)?(?:price|cost|money))\b`,
  String.raw`\b(?:double|twice)\s+(?:that|the\s+(?:\p{L}+\s+)?(?:price|cost|money)|the\s+\p{L}+|as\s+much)\b`,
  String.raw`(?<!\bthe\s)\b(?:same|double)(?:\s+(?:again|as\s+well|too))?$`,
].join("|"), "iu");
const moneyWords = /£|\d|\b(?:pounds?|quid|pence|hundred|thousand|grand|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/iu;
const numberWords = /\b(?:pounds?|quid|pence|hundred|thousand|grand|and|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|each|ish|odd)\b/giu;
const leading = /^(?:(?:and|then|so|but|plus|also|right|okay|ok)\b[\s,]*)+/iu;
// Words that name no work on their own.
const filler = new Set(("a an the and then so but plus also is are was were be will would it its it's that this these those they them " +
  "their there here he she we i i'll we'll you your for of as to on in at by with just only too well again same half double twice " +
  "third quarter price prices money rate cost costs amount charge labour labor size one other first last that's same's " +
  // When the work is done changes the rate, not the work: "weekend rate is double", "Christmas week so double that".
  "weekend weekends weekday weekdays saturday saturdays sunday sundays christmas easter week weeks holiday holidays bank evening " +
  "evenings night nights hours overtime out call callout emergency urgent " +
  // Who pays a share is not more work: "tenant pays half of that".
  "tenant tenants landlord customer customers client owner pays pay paid paying split invoice about only roughly around ish " +
  // Money terms, not work: "half that as a deposit", "same again on completion".
  "deposit deposits completion balance stage stages upfront payment payments " +
  // "same price as last time": a past job, not this one.
  "time times usual normal always before previous work job jobs").split(" "));
// A price that depends on a choice or a time ("if you want it on a weekend it's double") stays with its own row.
const conditional = /\b(?:if|unless|when|whether)\b/iu;

// Core caps a question at 500 characters; the quoted words are cut first, so a long sentence never fails the draft.
const QUESTION_MAX = 500;
const quoted = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
const question = (value: string) => ({ question: { value: quoted(value, QUESTION_MAX), provenance: { kind: "inferred" as const, note: "A human must resolve the source ambiguity" } } });
const spanOf = (line: Line) => line.description.provenance.kind === "extracted" ? line.description.provenance.span as Span : null;

type Clause = { start: number; end: number; sentenceStart: boolean };
function clausesOf(text: string): Clause[] {
  const out: Clause[] = [];
  let from = 0, sentenceStart = true;
  for (const match of text.matchAll(edge)) {
    out.push({ start: from, end: match.index, sentenceStart });
    sentenceStart = sentenceEnd.test(match[0]);
    from = match.index + match[0].length;
  }
  out.push({ start: from, end: text.length, sentenceStart });
  return out;
}
const hasMoney = (said: string) => moneyWords.test(said) || amounts(said).length > 0;
const names = (said: string) => said.toLowerCase().split(/[^\p{L}'’]+/u).filter(word => word.length >= 3 && !filler.has(word.replace(/’/gu, "'")));

// "Dining room like the hall but with coving so add eighty quid": the said amount is an extra on top of another
// room's price, not the room's whole price.
// "same price as the hall", "the same cost as the hall" and "same labour rate as the hall" compare prices too (#1367
// after-merge review).
// "same price as bedroom one" and "same price as that" name the other price without "the" (#1402 review).
// An explicit "same price/cost/rate as …" compares prices whatever the other work is called ("same price as downstairs",
// #1402 round 3); a bare "like"/"same as" still needs a recognisable reference.
const likeOther = new RegExp(String.raw`\b(?:same\s+(?:(?:labour|labor)\s+)?(?:price|cost|rate|money|charge|amount)\s+as\s+\p{L}|(?:like|same\s+(?:(?:labour|labor)\s+)?as)\s+(?:the\s+\p{L}+|that\b|this\b|${roomPart}(?!\p{L})))`, "iu");
// "add on £80" and a typed "+ £80" add to the other price too (#1402 round 2).
const addBefore = /(?:\b(?:add|adds|adding|plus|extra|another)(?:\s+on)?\s+(?:an?\s+)?(?:extra\s+)?|\+\s*)$/iu;
// "£80 extra" is an extra; "£300, extra coat included" is a whole price that includes more work. "More" and "on top"
// always compare with the other price, so "£80 more with prep included" stays an extra (#1402 review). The inclusion
// only counts when "extra" names the included work itself ("extra coat (of paint) included"): "£80 extra with prep
// included" is still £80 on top (#1402 round 2), and so is "£80 extra to have the coving included": the included work must
// be named straight after "extra", with no verb or linking word but "of" (#1402 round 3).
const linking = "with|and|but|plus|for|on|including|to|so|if|have|has|having|get|getting|got|make|making|the|a|an|it|its|is|be|being|that|this|which";
const addAfter = new RegExp(String.raw`^[\s,]*(?:more\b|on\s+top\b|extra\b(?!\s+(?:(?!(?:${linking})\b)\p{L}+\s+){1,4}(?:included|inclusive|thrown\s+in|free|(?:at\s+)?no\s+charge)\b))`, "iu");
const priceSpanOf = (line: Line) => line.unitPricePence.provenance.kind === "extracted" ? line.unitPricePence.provenance.span as Span : null;
// A sentence end, but not the point inside "£80.50".
const stopAt = (text: string, i: number) => /[.;!?\n]/u.test(text[i]!) && !(text[i] === "." && /\d/u.test(text[i - 1] ?? "") && /\d/u.test(text[i + 1] ?? ""));
function sentenceAround(text: string, at: number): [number, number] {
  let start = at, end = at;
  while (start > 0 && at - start < 300 && !stopAt(text, start - 1)) start--;
  while (end < text.length && end - at < 300 && !stopAt(text, end)) end++;
  return [start, end];
}

/** Adds an open row and a question for each clause that prices its work only by reference to another price. */
export function withRelativePriceRows(text: string, proposal: JobRecordProposal): JobRecordProposal {
  const template = proposal.lines[0];
  if (!template || !/\b(?:same|half|third|quarter|double|twice|like)\b/iu.test(text)) return proposal;
  proposal = withoutExtrasAsPrices(text, proposal);
  const sourceSpan = spanOf(template);
  if (!sourceSpan) return proposal;
  const clauses = clausesOf(text), added: Line[] = [], questions = [...proposal.questions];
  // The reader's own rows by where their words start, for a binary search per clause.
  const own = proposal.lines.map(line => ({ line, start: spanOf(line)?.start ?? -1 })).sort((a, b) => a.start - b.start);
  const ownRowIn = (from: number, to: number) => {
    let low = 0, high = own.length;
    while (low < high) { const mid = (low + high) >> 1; if (own[mid]!.start < from) low = mid + 1; else high = mid; }
    return low < own.length && own[low]!.start < to ? own[low]!.line : null;
  };
  for (let i = 0; i < clauses.length && added.length < MAX_ROWS; i++) {
    const clause = clauses[i]!;
    if (clause.end - clause.start > MAX_CLAUSE) continue;
    const said = text.slice(clause.start, clause.end);
    if (!relative.test(said.trim().replace(/\s+/gu, " ")) || hasMoney(said) || conditional.test(said)) continue;
    // "hall is the same price, two hundred and fifty pounds": an amount in pounds straight after, up to the next comma,
    // is this clause's own price.
    const rest = text.slice(clause.end, Math.min(text.length, clause.end + MAX_CLAUSE)).replace(/^\s*(?:,|\s(?:and|then|but|plus)\s)\s*/iu, "");
    const after = rest.slice(0, rest.search(/[,.;!?\n]|$/u));
    if (/£\s*\d|\b(?:pounds?|quid)\b/iu.test(after) && !names(after.replace(numberWords, " ")).length) continue;
    let start = clause.start;
    // "the hall ceiling, a third of that": the work is named in the clause before, within the same sentence.
    if (!names(said.replace(relative, " ")).length) {
      const before = clauses[i - 1];
      if (!before || clause.sentenceStart || before.end - before.start > MAX_CLAUSE) continue;
      const named = text.slice(before.start, before.end);
      if (hasMoney(named) || !names(named).length) continue;
      start = before.start;
    }
    let words = text.slice(start, clause.end);
    const lead = words.match(leading)?.[0].length ?? 0;
    start += lead; words = words.slice(lead);
    const trimmed = words.trimEnd(), end = start + trimmed.length;
    start += trimmed.length - trimmed.trimStart().length;
    if (end <= start) continue;
    const value = text.slice(start, end);
    if (added.some(line => spanOf(line)!.end > start)) continue;
    // The reader already gave this clause a row of its own ("Basin same as the toilet"): it keeps that row, and an
    // open one is asked about.
    const row = ownRowIn(start - 2, clause.end);
    if (row) {
      if (row.unitPricePence.value === null) questions.push(question(`You said “${quoted(value, 300)}” without its own price. What is the price for that work? Confirm it before quoting.`));
      continue;
    }
    added.push({ ...template,
      description: { value, provenance: { kind: "extracted", span: { ...sourceSpan, start, end } } },
      quantity: { value: "1", provenance: { kind: "defaulted", note: "One item per draft line; confirm before quoting" } },
      unit: { value: "item", provenance: { kind: "defaulted", note: "Draft work item; confirm before quoting" } },
      unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Confirm the price before quoting" } } } as Line);
    questions.push(question(`You said “${quoted(value, 300)}” without its own price. What is the price for that work? Confirm it before quoting.`));
  }
  if (!added.length) return questions.length === proposal.questions.length ? proposal : { ...proposal, questions };
  // Each new row goes after the last row that starts before it; the reader's own rows keep their order.
  const lines = [...proposal.lines];
  for (const row of added) {
    const at = spanOf(row)!.start;
    let index = lines.length;
    while (index > 0 && (spanOf(lines[index - 1]!)?.start ?? 0) > at) index--;
    lines.splice(index, 0, row);
  }
  return { ...proposal, lines, questions };
}

/** Opens a row whose price is an extra said on top of another room's price ("like the hall but … add eighty quid"). */
function withoutExtrasAsPrices(text: string, proposal: JobRecordProposal): JobRecordProposal {
  const questions = [...proposal.questions];
  let changed = false;
  const priced = proposal.lines.map(priceSpanOf).filter((span): span is Span => span !== null);
  const lines = proposal.lines.map(line => {
    const price = priceSpanOf(line);
    if (line.unitPricePence.value === null || !price) return line;
    const [start, end] = sentenceAround(text, price.start);
    // The comparison must be said for this work: an earlier priced item in the same sentence ends the look back, so
    // "… plus £80 for coving and fit a door for £120" doesn't open the door's own price (#1402 round 3).
    const from = priced.reduce((at, span) => span.end <= price.start && span.end > at ? span.end : at, start);
    if (!likeOther.test(text.slice(from, price.start)) || !(addBefore.test(text.slice(Math.max(start, price.start - 25), price.start))
      // The rest of the sentence after the price, so a long "extra coat of paint included" is read whole.
      || addAfter.test(text.slice(price.end, end)))) return line;
    changed = true;
    const said = text.slice(start, end).trim();
    questions.push(question(`You said “${quoted(said, 280)}”. Is “${quoted(text.slice(price.start, price.end), 100)}” extra on top of the other price, or the whole price? Confirm it before quoting.`));
    return { ...line, unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Confirm the price before quoting" } } } as Line;
  });
  return changed ? { ...proposal, lines, questions } : proposal;
}
