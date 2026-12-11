// XM-8 (8 Dec cross-model stress test, SQ-ST-07): a price changed, questioned or cancelled in the words straight after
// it ("Bleed the radiators, forty pounds. Oi, that's sixty for the bleed not forty", "Strip the wallpaper, £160. That's
// more like two hundred. Hmm, not sure", "Garage consumer unit, £500. Okay cancel that") was saved as first said. That
// row's price is opened with one question; a price is never set or changed here. The words looked at run from the price
// to the next row's own words (or 300 characters, at most three sentences), so each row is read in bounded time.
import type { JobRecordProposal, JobUnderstanding } from "@jobguard/core";
import { spokenPounds } from "./capture-fixture-parser.js";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const REACH = 300, SENTENCES = 4;
const NUMBER_WORDS = String.raw`ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand`;
const NUMBER = String.raw`(?:£\s?\d|\d{2,}|(?<![\p{L}])(?:${NUMBER_WORDS})(?![\p{L}]))`;
const W = (body: string) => String.raw`(?<![\p{L}'’])(?:${body})(?![\p{L}])`;
/** The price is dropped or left unsure: no new figure is needed. */
const UNSURE = W(String.raw`(?:cancel|scrap|forget)\s+(?:that|it)(?:\s+\p{L}+)?|not\s+sure|(?:i['’]?ll|let\s+me|need\s+to)\s+check(?:\s+(?:the|my|me|on)\s+\p{L}+)?|was\s+that\s+[^.?!]{0,40}\s+or|was\s+that\s+with|not\s+doing\s+(?:that|it)(?![\p{L}])|(?:you|we|they)['’]?re\s+not\s+doing\s+the\s+\p{L}+`);
/** A change said next to another figure ("that's sixty for the bleed not forty", "more like two hundred", "call it
 * seven hundred", "with fitting it's a hundred and sixty", "Eighteen with the soft close", "No, sixty-five"). */
const CHANGE = W(String.raw`not\s+${NUMBER}|more\s+like|call\s+it|make\s+(?:it|that)|say|no(?=[\s,]+${NUMBER})|actually|instead|with\s+(?:the\s+)?[\p{L}-]+(?:\s+[\p{L}-]+){0,2}(?:\s+(?:it['’]s|that['’]s|it\s+is)|(?:,?(?=\s+${NUMBER})))|(?:that['’]s|it['’]s)\s+(?:just|only)|double|go\s+on\s+then|right\s+so|right,?(?=\s+${NUMBER})|yeah,?(?=\s+${NUMBER})|${NUMBER}[\p{L}\s-]{0,30}\s+with\s+the(?=\s)|easter|weekend|saturday|sunday`);
const CUES = new RegExp(String.raw`(${UNSURE})|(${CHANGE})|^[\s,.:;…-]*(?:no|nah|sorry)(?![\p{L}])`, "giu");
const NUMBER_RE = new RegExp(NUMBER, "iu");
const CUE = /cancel|scrap|forget|not|check|was that|more like|call it|make|say|no|actually|instead|with|just|only|double|go on|right|yeah|easter|weekend|saturday|sunday/iu;
/** The whole quote changed, not this row ("That's £594.65, call it £590", "call it a hundred quid for the lot"). */
const WHOLE = /(?<![\p{L}])(?:total|all\s+told|altogether|for\s+(?:the\s+lot|everything|the\s+(?:whole|job))|the\s+lot|whole\s+(?:lot|thing|job)|comes?\s+to|came\s+to|percent|per\s+cent|knock|mates\s+rates|that['’]s\s+it)(?![\p{L}])/iu;
/** Words that may stand between the price and the change: fillers, a speaker's name, a customer's question. */
const FILLER = new Set(("oi oh okay ok actually hang on no nah wait erm er um uh hmm right yeah yes sorry then so and well just mate "
  + "love pet like normally usually square metre metres meter an hour day that's thats that it's its it is was i i'm im me you said can do let's lets a bit the for each a metre per").split(" "));
const MONEY_WORD = new RegExp(String.raw`^(?:£?\d[\d,.]*|pounds?|quid|and|a|${NUMBER_WORDS}|one|two|three|four|five|six|seven|eight|nine)$`, "iu");
/** Words after "cancel that" or "I'll check my" that still point at the price itself. */
const OWN = /^(?:then|now|please|actually|mate|one|price|prices|figure|sheet|notes?|book|list|quote|then|anyway|okay|ok)$/iu;
const ROW_WORD = /\p{L}{3,}/gu;
function plainBefore(before: string, row: ReadonlySet<string>): boolean {
  const words = before.replace(/[^.!?]*\?/gu, " ").replace(/(?<![\p{L}])\p{L}+:/gu, " ").toLowerCase().match(/[\p{L}\d£'’.,]+/gu) ?? [];
  return words.every(raw => {
    const word = raw.replace(/^[.,]+|[.,]+$/gu, "").replace(/’/gu, "'");
    return !word || FILLER.has(word) || MONEY_WORD.test(word) || row.has(word) || row.has(word.replace(/s$/u, ""));
  });
}
const UNITS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const FIGURE_WORD = String.raw`(?:a|one|two|three|four|five|six|seven|eight|nine|${NUMBER_WORDS}|half)(?![\p{L}])`;
const FIGURE = new RegExp(String.raw`£\s?(\d[\d,]*(?:\.\d+)?)|(?<![\d.,])(\d[\d,]*(?:\.\d+)?)|(?<![\p{L}])(${FIGURE_WORD}(?:[\s-]+(?:and\s+)?${FIGURE_WORD})*)`, "giu");
/** The first figure said at or after `from`, in pounds, when it reads plainly ("two hundred", "£590", "one ninety"). */
function figureAt(text: string, from: number): number | null {
  const slice = text.slice(from, from + 120);
  for (const match of slice.matchAll(FIGURE)) {
    if (match[1] ?? match[2]) return Number((match[1] ?? match[2])!.replace(/,/gu, ""));
    const words = match[3]!.toLowerCase().replace(/-/gu, " ").replace(/\s+/gu, " ");
    if (!NUMBER_RE.test(words)) continue;
    const grand = /^(\w+)\s+(?:and\s+a\s+half\s+)?grand$/u.exec(words);
    if (grand && UNITS[grand[1]!]) return UNITS[grand[1]!]! * 1000 + (/half/u.test(words) ? 500 : 0);
    const pounds = spokenPounds(words);
    if (pounds !== null) return pounds;
    const pair = /^(one|two|three|four|five|six|seven|eight|nine)\s+(\w+(?:\s+\w+)?)$/u.exec(words);
    const tail = pair ? spokenPounds(pair[2]!) : null;
    return pair && tail !== null && tail >= 10 && tail < 100 ? UNITS[pair[1]!]! * 100 + tail : null;
  }
  return null;
}

/** Is the price at `price` (`pence`, on the row described as `row`), with the next row's words starting at `next`,
 * changed or left unsure straight after it? The change must follow the price with only fillers, figures, the row's own
 * words or a customer's question between; a change to the whole quote, or to a figure far from this one, is not it. */
export function changedAfter(text: string, price: Span, next: number, row = "", pence: number | null = null): boolean {
  let end = Math.min(next, price.end + REACH, text.length), stops = 0, at = price.end;
  while (at < end && /[\s.,…!?]/u.test(text[at]!)) at++;
  for (; at < end; at++) {
    if (!/[.!?\n…]/u.test(text[at]!) || at + 1 < end && /[.!?\n…]/u.test(text[at + 1]!)) continue;
    if (++stops === SENTENCES) { end = at; break; }
  }
  const after = text.slice(price.end, end);
  if (!CUE.test(after)) return false;
  const words = new Set((row.toLowerCase().match(ROW_WORD) ?? []).map(word => word.replace(/s$/u, "")));
  for (const found of after.matchAll(CUES)) {
    const cueAt = found.index + found[0].length - found[0].replace(/^[\s,.:;…-]*/u, "").length;
    if (!plainBefore(after.slice(0, cueAt), words)) return false;
    const sentenceStart = Math.max(after.lastIndexOf(".", cueAt - 1), after.lastIndexOf("?", cueAt - 1), after.lastIndexOf("!", cueAt - 1)) + 1;
    const sentenceEnd = after.slice(cueAt).search(/[.!?\n]/u);
    const sentence = after.slice(sentenceStart, sentenceEnd < 0 ? after.length : cueAt + sentenceEnd);
    if (WHOLE.test(after.slice(0, sentenceStart + sentence.length))) return false;
    if (found[1]) {
      // "cancel that door", "I'll check the hinges": a named thing that is not this row is not about its price.
      const thing = /(?:not\s+doing\s+the|(?:cancel|scrap|forget)\s+(?:that|it)|check\s+(?:the|my|me|on))\s+(\p{L}+)$/iu.exec(found[1]);
      if (!thing || OWN.test(thing[1]!) || words.has(thing[1]!.toLowerCase().replace(/s$/u, ""))) return true;
      continue;
    }
    // The new figure is said in the change's own sentence ("Actually make that three" is a count, and a figure in a
    // later sentence is another row's); after a bare "no / sorry / actually" only plain words may come before it.
    const rest = sentence.slice(cueAt - sentenceStart), cue = found[0].slice(cueAt - found.index);
    const number = rest.search(NUMBER_RE);
    // The new figure follows the change closely ("call it seven hundred", "with fitting it's a hundred and sixty").
    if (number < 0 || number > cue.length + 40) continue;
    if (/^(?:no|nah|sorry|actually|make\s+(?:that|it)|call\s+it|say|not)$/iu.test(cue) && !plainBefore(rest.slice(cue.length, number), words)) return false;
    // "Call it five hundred and fifty for the kitchen": the change is for something this row is not.
    const forOther = /(?<![\p{L}])for\s+(?:the|all\s+the|both)\s+(\p{L}+)/iu.exec(rest);
    if (forOther && !words.has(forOther[1]!.toLowerCase().replace(/s$/u, ""))) return false;
    const figure = figureAt(after, cueAt + (NUMBER_RE.test(cue) ? 0 : cue.length));
    if (figure === null || pence === null) return true;
    // The same figure said again ("Sixty-five, right") is not a change; a later cue may still be one.
    // "that's sixty for the bleed not forty": saying this row's figure after "not" takes it back.
    if (figure * 100 === pence) { if (/^not\s/iu.test(cue)) return true; continue; }
    const ratio = figure * 100 / pence;
    return ratio > 1 / 3 && ratio < 3;
  }
  return false;
}
/** The row's own words said before its price ("plaster the dining room"), not words a reader ran on past it. */
function rowWords(text: string, description: Cited, price: Span): string {
  const words = description.provenance.kind === "extracted" ? description.provenance.span ?? null : null;
  return words && words.start < price.start ? text.slice(words.start, Math.min(words.end, price.start)) : "";
}
/** A written list joined by ";" or with no space after its stops ("200 pounds;make that …", "£200.Kitchen …") is left
 * to the written-correction readers, whose outcomes are pinned (RT-17): this pass reads spoken notes only. */
const WRITTEN_LIST = /;|[.,](?=[\p{L}£])/u;
const spanOf = (cited: Cited | null | undefined) => cited?.provenance.kind === "extracted" ? cited.provenance.span ?? null : null;
export const changedQuestion = (said: string) =>
  `The price “${said.trim().slice(0, 80)}” was changed or questioned straight after it was said. It is not kept; what is the right price?`;
const opened = { value: null, provenance: { kind: "defaulted" as const, note: "Price changed or questioned after it was said" } };

/** A row with no price whose words are only the reaction to the price before it ("That's more like two hundred", "Hmm,
 * not sure", "Eighteen with the soft close", "No wait, was that with the new board?", "Dave: with the ridge pointing"). */
const REACTION = new RegExp(String.raw`^[\s"'“‘(-]*(?:[\p{L}]+:\s*)?(?:that['’]?s|it['’]?s|with|hmm+|hang\s+on|ok(?:ay)?|oh|yeah|yes|no|nah|right|sorry|actually|wait|let['’]s|call\s+it|go\s+on|does|do\s+you|can\s+you|is\s+that|was\s+that|so\s+that['’]s|${NUMBER})(?![\p{L}])|\?\s*$`, "iu");
/** Where each row's own words start, in order, so the words after a price stop at the next row. A row with no price
 * whose words are only a reaction to the price is not a new row here: the change is often read as one. */
function nextStarts(text: string, lines: readonly { description: Cited & { value?: string | null }; unitPricePence: Cited & { value: number | null } }[]): number[] {
  const starts: number[] = [];
  for (const line of lines) {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    const words = spanOf(line.description);
    if (price) starts.push(words && words.start < price.start ? words.start : price.start);
    else if (words && !REACTION.test(text.slice(words.start, words.end))) starts.push(words.start);
  }
  return starts.sort((a, b) => a - b);
}
function nextAfter(starts: readonly number[], at: number, text: string): number {
  let low = 0, high = starts.length;
  while (low < high) { const mid = (low + high) >> 1; if (starts[mid]! <= at) low = mid + 1; else high = mid; }
  return low < starts.length ? starts[low]! : text.length;
}

/** Capture reader: opens each row whose price is changed or questioned straight after it, with one question each. */
export function openChangedPriceProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!CUE.test(text) || WRITTEN_LIST.test(text)) return proposal;
  const starts = nextStarts(text, proposal.lines as never);
  let questions: JobRecordProposal["questions"] | null = null;
  const lines = proposal.lines.map(line => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !changedAfter(text, price, nextAfter(starts, price.end - 1, text), rowWords(text, line.description, price), line.unitPricePence.value)) return line;
    (questions ??= [...proposal.questions]).push({ question: { value: changedQuestion(text.slice(price.start, price.end)), provenance: { kind: "inferred", note: "A human must resolve the source ambiguity" } } });
    return { ...line, unitPricePence: opened } as typeof line;
  });
  return questions ? { ...proposal, lines, questions } : proposal;
}

/** Reader A: the same for its lines. */
export function openChangedPriceUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!CUE.test(text) || WRITTEN_LIST.test(text)) return understanding;
  const starts = nextStarts(text, understanding.lines as never);
  let questions: T["questions"] | null = null;
  const lines = understanding.lines.map((line, lineIndex) => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    if (!price || !changedAfter(text, price, nextAfter(starts, price.end - 1, text), rowWords(text, line.description, price), line.unitPricePence.value)) return line;
    questions ??= [...understanding.questions];
    if (questions.length < 200) questions.push({ text: changedQuestion(text.slice(price.start, price.end)), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened };
  });
  return questions ? { ...understanding, lines, questions } : understanding;
}
