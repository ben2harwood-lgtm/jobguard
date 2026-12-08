// XM-3 (8 Dec cross-model stress test, SQ-ST-07): work the builder says was already done or already charged ("Boiler
// service was done in January, £110", "Masking tape I already charged, £12", "Fixed the tap last week for £25") is not
// part of this quote. Its price is opened with one question: the row stays so the builder can add it back if it does
// belong. A price is only ever opened here, never set or changed. The words looked at are the price's own stretch of
// its sentence: from the sentence start (or the money said before it) to the price, plus what follows the price up to
// the next money or the sentence end ("…two hundred quid, already invoiced").
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const PAST_VERB = String.raw`(?:did|done|fitted|built|made|fixed|finished|completed|went\s+in|stripped(?:\s+out)?|ran|run|papered|repointed|patched|unblocked|took|charged|invoiced|laid|hung|replaced|installed|serviced|cleared|tiled|painted|plastered|skimmed|settled|paid)`;
const WEEKDAY = String.raw`(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)`;
const MONTH = String.raw`(?:january|february|march|april|may|june|july|august|september|october|november|december)`;
const WHEN = String.raw`(?:last\s+(?:week|month|year|time|spring|summer|autumn|winter|night|weekend|visit|job|${WEEKDAY})|yesterday|earlier(?:\s+(?:today|on|this\s+week))?|the\s+other\s+day|this\s+morning|in\s+(?:the\s+)?(?:${MONTH}|spring|summer|autumn|winter)|on\s+${WEEKDAY}|${WEEKDAY})`;
const W = (body: string) => new RegExp(String.raw`(?<![\p{L}'’])(?:${body})(?![\p{L}])`, "iu");
/** Already, next to a past verb ("already done", "done already", "I've already run", "already charged"). */
const ALREADY = W(String.raw`already\s+(?:\p{L}+\s+){0,2}${PAST_VERB}|${PAST_VERB}(?:\s+\S+){0,6}\s+already|already\s+(?:invoiced|charged|settled|paid|sorted|done)|(?:['’]s|is|was|were|been)\s+(?:all\s+|half\s+)?done(?!\s+(?:by|for|properly|right|before|once|when|first))`);
/** Money already settled ("already invoiced", "they've settled up", "cash in hand", "not part of this"). */
const SETTLED = W(String.raw`(?:i|we)['’]ve\s+(?:charged|invoiced|taken|been\s+paid)|invoiced|settled(?:\s+up)?|(?:been|they've|they\s+have|it's|that's)\s+paid|paid\s+(?:up|for\s+already)|that's\s+sorted|not\s+part\s+of\s+this(?:\s+(?:quote|job))?`);
const WHEN_RE = W(WHEN), VERB_RE = W(String.raw`${PAST_VERB}|was|were`);
const FUTURE = W(String.raw`will|['’]ll|going\s+to|gonna|tomorrow|next\s+(?:week|month|time|${WEEKDAY})|to\s+do|still\s+to|plan(?:ning)?\s+to`);
const STOP = /[.!?;\n]/u, WINDOW = 240;

const MONEY = /£\s?\d|(?<![\p{L}])(?:pounds?|quid|grand)(?![\p{L}])/giu;
/** Words that start the next piece of work: a cue after one of these is about that work, not this price. */
const NEXT = /(?<![\p{L}'’])(?<!(?:first|second|the|a|this|my|your)\s)(?:so|then|now|next|new|plus|also|and|actually|but|replacing|fitting|fixing|painting|hanging|tiling|laying|stripping|cleaning|repairing|sealing|changing|removing|installing|supplying|replace|fit|fix|supply|install|paint|hang|rehang|tile|lay|strip|skim|clean|unblock|repair|rebuild|seal|reseal|refit|rebed|bleed|change|remove|take\s+out|put\s+in|after\s+that|this\s+time|today|on\s+top|still\s+to\s+do|remaining|what['’]s\s+left)(?![\p{L}])/giu;
/** Is the price at `price` said as work already done or already charged? The words looked at run from the sentence
 * start, the last money said or the last "so / then / now / new …" before the price, to the next money, "so / then …"
 * or the sentence end after it. Words after the price count only when no more money follows in the sentence. */
export function saidAsPastWork(text: string, price: Span): boolean {
  // At most WINDOW characters each side, so a long run-on note is read in linear time (rows x window).
  let start = price.start;
  while (start > 0 && price.start - start < WINDOW && !STOP.test(text[start - 1]!)) start--;
  let end = price.end;
  while (end < text.length && end - price.end < WINDOW && !STOP.test(text[end]!)) end++;
  const sentence = text.slice(start, end), at = price.start - start, after = price.end - start;
  let from = 0, to = sentence.length, moneyAfter = false;
  for (const found of sentence.matchAll(MONEY)) {
    const i = found.index!;
    if (i + found[0].length <= at) from = Math.max(from, i + found[0].length);
    else if (i >= after) { moneyAfter = true; to = Math.min(to, i); }
  }
  for (const found of sentence.matchAll(NEXT)) {
    const i = found.index!;
    if (i + found[0].length <= at) from = Math.max(from, i + found[0].length);
    else if (i >= after) to = Math.min(to, i);
  }
  const lead = sentence.slice(from, at), tail = moneyAfter ? "" : sentence.slice(after, to), both = `${lead} £ ${tail}`;
  if (FUTURE.test(lead)) return false;
  // Said before the price, or around it ("Took £40 cash for the call out already", "that was £300 last week").
  return ALREADY.test(both) || SETTLED.test(both) || (WHEN_RE.test(both) && VERB_RE.test(both));
}
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
const clip = (value: string, max: number) => value.trim().slice(0, max);
export const pastWorkQuestion = (description: string) =>
  `Was “${clip(description, 120)}” already done or charged? Its price is not kept in this quote; add it back if it belongs.`;
const opened = { value: null, provenance: { kind: "defaulted" as const, note: "Said as work already done or charged" } };
const PAST_CUE = /already|invoiced|settled|paid|cash in hand|sorted|part of this|last|yesterday|earlier|other day|morning|january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|spring|summer|autumn|winter/iu;

/** Capture reader: opens each row whose price was said as past or already-charged work, with one question each. */
export function openPastWorkProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!PAST_CUE.test(text)) return proposal;
  let questions: JobRecordProposal["questions"] | null = null;
  const lines = proposal.lines.map(line => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    (questions ??= [...proposal.questions]).push({ question: { value: pastWorkQuestion(line.description.value), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    return { ...line, unitPricePence: opened } as typeof line;
  });
  return questions ? { ...proposal, lines, questions } : proposal;
}

/** Reader A: the same for its lines. */
export function openPastWorkUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!PAST_CUE.test(text)) return understanding;
  let questions: T["questions"] | null = null;
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !saidAsPastWork(text, price)) return line;
    questions ??= [...understanding.questions];
    if (questions.length < 200) questions.push({ text: pastWorkQuestion(line.description.value), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened };
  });
  return questions ? { ...understanding, lines, questions } : understanding;
}
