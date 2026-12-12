// XM-8 (8 Dec cross-model stress test, SQ-ST-07): a price changed, questioned or cancelled in the words straight after
// it ("Bleed the radiators, forty pounds. Oi, that's sixty for the bleed not forty", "Strip the wallpaper, £160. That's
// more like two hundred. Hmm, not sure", "Garage consumer unit, £500. Okay cancel that") was saved as first said. That
// row's price is opened with one question; a price is never set or changed here. The words looked at run from the price
// to the next row's own words (or 300 characters, at most three sentences), so each row is read in bounded time.
import { parsePoundsToPence, type JobRecordProposal, type JobUnderstanding } from "@jobguard/core";
import { spokenPounds } from "./capture-fixture-parser.js";

type Span = { start: number; end: number };
type Cited = { provenance: { kind: string; span?: Span } };

const REACH = 300, SENTENCES = 4;
const NUMBER_WORDS = String.raw`ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand`;
const NUMBER = String.raw`(?:£\s?\d|\d{2,}|(?<![\p{L}])(?:${NUMBER_WORDS})(?![\p{L}])|(?<![\p{L}\d])(?:\d|one|two|three|four|five|six|seven|eight|nine)\s+(?:pounds?|quid)(?![\p{L}]))`;
// Round 3 P1-4: a single-digit amount counts only with its money word ("eight pounds"), never as a count ("make that three").
const W = (body: string) => String.raw`(?<![\p{L}'’])(?:${body})(?![\p{L}])`;
/** The price is dropped or left unsure: no new figure is needed. */
const UNSURE = W(String.raw`(?:cancel|scrap|forget)\s+(?:that|it)(?:\s+\p{L}+)?|not\s+sure|(?:i['’]?ll|let\s+me|need\s+to)\s+check(?:\s+(?:the|my|me|on)\s+\p{L}+)?|was\s+that\s+[^.?!]{0,40}\s+or|was\s+that\s+with|not\s+doing\s+(?:that|it)(?![\p{L}])|(?:you|we|they)['’]?re\s+not\s+doing\s+the\s+\p{L}+`);
/** A change said next to another figure ("that's sixty for the bleed not forty", "more like two hundred", "call it
 * seven hundred", "with fitting it's a hundred and sixty", "Eighteen with the soft close", "No, sixty-five"). */
const CHANGE = W(String.raw`not\s+${NUMBER}|more\s+like|call\s+it|make\s+(?:it|that)|say|no(?=[\s,]+${NUMBER})|actually|instead|with\s+(?:the\s+)?[\p{L}-]+(?:\s+[\p{L}-]+){0,2}(?:\s+(?:it['’]s|that['’]s|it\s+is)|(?:,?(?=\s+${NUMBER})))|(?:that['’]s|it['’]s)\s+(?:just|only)|double|go\s+on\s+then|right\s+so|right,?(?=\s+${NUMBER})|yeah,?(?=\s+${NUMBER})|${NUMBER}[\p{L}\s-]{0,30}\s+with\s+the(?=\s)|easter|weekend|saturday|sunday`);
const CUES = new RegExp(String.raw`(${UNSURE})|(${CHANGE})|^[\s,.:;…-]*(?:no|nah|sorry)(?![\p{L}])`, "giu");
const NUMBER_RE = new RegExp(NUMBER, "iu");
const CUE = /sorry|wait|hang on|unsure|rather|nope|yep|nah|cancel|scrap|forget|not|check|was that|more like|call it|make|say|no|actually|instead|with|just|only|double|go on|right|yeah|yes|easter|weekend|saturday|sunday/iu;
/** The whole quote changed, not this row ("That's £594.65, call it £590", "call it a hundred quid for the lot"). */
const WHOLE = /(?<![\p{L}])(?:total|all\s+told|altogether|for\s+(?:the\s+lot|everything|the\s+(?:whole|job))|the\s+lot|whole\s+(?:lot|thing|job)|comes?\s+to|came\s+to|percent|per\s+cent|knock|mates\s+rates|that['’]s\s+it)(?![\p{L}])/iu;
/** Words that may stand between the price and the change: fillers, a speaker's name, a customer's question. */
const FILLER = new Set(("oi oh okay ok actually hang on no nah wait erm er um uh hmm right yeah yes sorry then so and well just mate "
  + "plus vat inc incl including ex exc excl excluding "
  + "love pet like normally usually square metre metres meter an hour day that's thats that it's its it is was i i'm im me you said can do let's lets a bit the for each a metre per").split(" "));
const MONEY_WORD = new RegExp(String.raw`^(?:£?\d[\d,.]*|pounds?|quid|and|a|${NUMBER_WORDS}|one|two|three|four|five|six|seven|eight|nine)$`, "iu");
/** Words after "cancel that" or "I'll check my" that still point at the price itself. */
const OWN = /^(?:then|now|please|actually|mate|one|price|prices|figure|sheet|notes?|book|list|quote|then|anyway|okay|ok)$/iu;
const ROW_WORD = /\p{L}{3,}/gu;
// Round 3 P2-8: a bare "it" ("not sure when it will be delivered") is not the price; "it's right" is.
const PRICE_WORDS = /(?<![\p{L}])(?:price|prices|figure|cost|costs|rate|sheet|quote|pounds?|quid|£|that|it(?:['’]s|\s+is)\s+(?:right|correct|enough|too|ok|okay|fair))(?![\p{L}])/iu;
const PRICE_NAMED = /(?<![\p{L}])(?:price|prices|figure|cost|costs|rate|sheet|quote|pounds?|quid|£|it(?:['’]s|\s+is)\s+(?:right|correct|enough|too|ok|okay|fair))(?![\p{L}])/iu;
/** Cues that say plainly which figure replaces the price: no size check (review P1-2: £60 → "more like two hundred"). */
const EXPLICIT = /^(?:more\s+like|no|actually|instead)(?![\p{L}])/iu;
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
/** Pence said after spoken pounds ("… pounds and fifty pence", "… pounds 50p"). */
const PENCE_AFTER = new RegExp(String.raw`^\s+(?:pounds?|quid)\s+(?:and\s+)?(\d{1,2}|(?:${FIGURE_WORD}[\s-]*){1,2})\s*(?:pence|p)(?![\p{L}])`, "iu");
/** The first figure said at or after `from`, in whole pence, when it reads plainly ("two hundred", "£590", "one ninety",
 * "a hundred and sixty pounds and fifty pence"). Review P2-5: exact pence, never floating-point pounds. */
function figureAt(text: string, from: number): number | null {
  const slice = text.slice(from, from + 120);
  for (const match of slice.matchAll(FIGURE)) {
    const digits = match[1] ?? match[2];
    if (digits) {
      let whole: number;
      try { whole = parsePoundsToPence(digits.replace(/,/gu, "")); } catch { return null; }
      // Round 2 P1-5: "160 pounds and 50p" reads to its pence, as the spoken words do.
      if (digits.includes(".")) return whole;
      const pence = PENCE_AFTER.exec(slice.slice(match.index + match[0].length));
      const extra = pence ? /^\d/u.test(pence[1]!) ? Number(pence[1]) : spokenPounds(pence[1]!.trim().replace(/-/gu, " ")) : 0;
      return extra !== null && extra < 100 ? whole + extra : null;
    }
    const words = match[3]!.toLowerCase().replace(/-/gu, " ").replace(/\s+/gu, " ");
    if (!NUMBER_RE.test(words)) continue;
    const grand = /^(\w+)\s+(?:and\s+a\s+half\s+)?grand$/u.exec(words);
    if (grand && UNITS[grand[1]!]) return (UNITS[grand[1]!]! * 1000 + (/half/u.test(words) ? 500 : 0)) * 100;
    let pounds = spokenPounds(words);
    if (pounds === null) {
      const pair = /^(one|two|three|four|five|six|seven|eight|nine)\s+(\w+(?:\s+\w+)?)$/u.exec(words);
      const tail = pair ? spokenPounds(pair[2]!) : null;
      pounds = pair && tail !== null && tail >= 10 && tail < 100 ? UNITS[pair[1]!]! * 100 + tail : null;
    }
    if (pounds === null || !Number.isSafeInteger(pounds)) return null;
    const pence = PENCE_AFTER.exec(slice.slice(match.index + match[0].length));
    const extra = pence ? /^\d/u.test(pence[1]!) ? Number(pence[1]) : spokenPounds(pence[1]!.trim().replace(/-/gu, " ")) : 0;
    return extra !== null && extra < 100 ? pounds * 100 + extra : null;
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
  // Review P1-3: only a written list at this price ("200 pounds;make that …") is left to the written-correction
  // readers; a missing space or a ";" elsewhere in the note doesn't turn the check off.
  if (!CUE.test(after)) return false;
  // Round 3 P2-7: in a spoken note only the separator between the price and its change counts ("More like £120; Paint
  // the gate"); RT-17's written lists are unchanged.
  CUES.lastIndex = 0;
  const firstCue = CUES.exec(after); CUES.lastIndex = 0;
  const listEnd = firstCue ? price.end + firstCue.index + firstCue[0].length : end;
  // A note written as a list anywhere (a stop with no space after it) keeps the whole-stretch rule.
  if (WRITTEN_LIST.test(text.slice(price.start, end + 1))
    && (WRITTEN_LIST.test(text.slice(price.start, Math.min(end + 1, listEnd + 1))) || /[.,](?=[\p{L}£])/u.test(text))) return false;
  const words = new Set((row.toLowerCase().match(ROW_WORD) ?? []).map(word => word.replace(/s$/u, "")));
  for (const found of after.matchAll(CUES)) {
    const cueAt = found.index + found[0].length - found[0].replace(/^[\s,.:;…-]*/u, "").length;
    if (!plainBefore(after.slice(0, cueAt), words)) return false;
    const sentenceStart = Math.max(after.lastIndexOf(".", cueAt - 1), after.lastIndexOf("?", cueAt - 1), after.lastIndexOf("!", cueAt - 1)) + 1;
    const sentenceEnd = after.slice(cueAt).search(/[.!?\n]/u);
    const sentence = after.slice(sentenceStart, sentenceEnd < 0 ? after.length : cueAt + sentenceEnd);
    if (WHOLE.test(after.slice(0, sentenceStart + sentence.length))) return false;
    if (found[1]) {
      // Review P2-6: "I'll check with the tenant about access" is about something else unless its sentence names a price.
      // Round 2 P2-8: the same for "not sure when the tenant can let us in".
      const about = /^\s+(with|about|if|whether|when|what|how|that|who|where)(?![\p{L}])/iu.exec(after.slice(found.index + found[0].length));
      // Round 4 P2-6: after "when / if / whether …" a bare "that" is the thing, not the price ("not sure when that will
      // be delivered"); after "about" it is the price ("not sure about that").
      if (/(?:check|not\s+sure)$/iu.test(found[1]) && about
        && !(/^about$/iu.test(about[1]!) ? PRICE_WORDS : PRICE_NAMED).test(sentence.slice(cueAt - sentenceStart))) continue;
      // "cancel that door", "I'll check the hinges": a named thing that is not this row is not about its price.
      const thing = /(?:not\s+doing\s+the|(?:cancel|scrap|forget)\s+(?:that|it)|check\s+(?:the|my|me|on))\s+(\p{L}+)$/iu.exec(found[1]);
      if (!thing || OWN.test(thing[1]!) || words.has(thing[1]!.toLowerCase().replace(/s$/u, ""))) return true;
      continue;
    }
    // The new figure is said in the change's own sentence ("Actually make that three" is a count, and a figure in a
    // later sentence is another row's); after a bare "no / sorry / actually" only plain words may come before it.
    const rest = sentence.slice(cueAt - sentenceStart), cue = found[0].slice(cueAt - found.index);
    const number = rest.search(NUMBER_RE);
    // Round 4 P1-2: "Yes, £120 instead": the new figure said just before "instead / actually" in the same sentence.
    if (number < 0 && /^(?:instead|actually)$/iu.test(cue)) {
      const before = sentence.slice(0, cueAt - sentenceStart), at = before.search(NUMBER_RE);
      if (at >= 0 && plainBefore(before.slice(0, at), words)) {
        const figure = figureAt(after, sentenceStart + at);
        if (figure !== null && figure !== pence) return true;
      }
    }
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
    if (figure === pence) { if (/^not\s/iu.test(cue)) return true; continue; }
    if (EXPLICIT.test(cue)) return true;
    // A weaker cue ("with the soft close", "yeah") names a change only for a figure near this one; a later cue may still.
    const ratio = figure / pence;
    if (ratio > 1 / 3 && ratio < 3) return true;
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
const opened = () => ({ value: null, provenance: { kind: "defaulted" as const, note: "Price changed or questioned after it was said" } });
const totalQuestion = (said: string) =>
  `The whole-job price “${said.trim().slice(0, 80)}” no longer matches the rows once a changed price is left open. What is the right total?`;

/** A row with no price whose words are only the reaction to the price before it ("That's more like two hundred", "Hmm,
 * not sure", "Eighteen with the soft close", "No wait, was that with the new board?", "Dave: with the ridge pointing"). */
const REACTION = new RegExp(String.raw`^[\s"'“‘(-]*(?:[\p{L}]+:\s*)?(?:that['’]?s|it['’]?s|with|hmm+|hang\s+on|ok(?:ay)?|oh|yeah|yes|no|nah|right|sorry|actually|wait|let['’]s|call\s+it|go\s+on|does|do\s+you|can\s+you|is\s+that|was\s+that|so\s+that['’]s|more\s+like|not\s+sure|make\s+(?:it|that)|instead|i['’]?m\s+not\s+sure|i\s+am\s+not\s+sure|(?:let\s+me|i['’]?ll|i\s+need\s+to|need\s+to)\s+check|${NUMBER})(?![\p{L}])|\?\s*$`, "iu");
/** Where each row's own words start, in order, so the words after a price stop at the next row. A row with no price
 * whose words are only a reaction to the price is not a new row here: the change is often read as one. */
const REACTION_WORDS = /(?<![\p{L}'’])(?:that['’]?s|it['’]?s|with|hmm+|hang\s+on|ok(?:ay)?|oh|yeah|yes|no|nah|right|sorry|actually|wait|let['’]s|call\s+it|go\s+on|so|more\s+like|not\s+sure|make\s+(?:it|that)|erm|um|er|instead)(?![\p{L}])/giu;
type Row = { description: Cited & { value?: string | null }; unitPricePence: Cited & { value: number | null } };
/** Review P1-1: a priced row whose own words are only a reaction ("More like £120", "Make it £90") is the change to the
 * price before it, not another piece of work. */
/** Round 3 P1-2: hesitation said first ("Erm more like £120") is not a row's own words. */
const LEAD_FILLER = /^[\s"'“‘(-]*(?:(?:erm+|um+|uh+|er+|hmm+|ah+)[\s,.…-]+)+/iu;
const isReaction = (own: string) => REACTION.test(own.replace(LEAD_FILLER, ""));
function reactionRow(text: string, line: Row): boolean {
  const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence), words = spanOf(line.description);
  if (!price || !words || words.start >= price.start) return false;
  const own = text.slice(words.start, Math.min(words.end, price.start));
  // Round 2 P1-2: every reaction word goes, not only the first ("Hmm more like £120").
  return isReaction(own) && !/\p{L}{3,}/u.test(own.replace(REACTION_WORDS, " ").replace(/(?<![\p{L}])(?:pounds?|quid|for|it|that|the|price|then)(?![\p{L}])/giu, ""));
}
function nextStarts(text: string, lines: readonly Row[]): number[] {
  const starts: number[] = [];
  for (const line of lines) {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    const words = spanOf(line.description);
    if (price && !reactionRow(text, line)) starts.push(words && words.start < price.start ? words.start : price.start);
    else if (!price && words && !isReaction(text.slice(words.start, words.end))) starts.push(words.start);
  }
  return starts.sort((a, b) => a - b);
}
/** Which rows open: a price changed straight after it, and a reaction row that changed the price just before it. */
type Open = false | "changed" | "repeat";
/** Round 4 P1-3: where the last £ figure before `at` starts ("£160 for the whole job. More like £180"). */
const POUND_FIGURE = /£\s?\d[\d,]*(?:\.\d+)?/gu;
function lastPoundBefore(text: string, at: number): number {
  let found = -1;
  for (const match of text.slice(Math.max(0, at - REACH), at).matchAll(POUND_FIGURE)) found = Math.max(0, at - REACH) + match.index;
  return found;
}
/** Round 5 narrowing (coordinator, 12 Dec): a correction or doubt cue anywhere in a sentence ("More like £120", "Yes,
 * £120", "Dave: actually £120", "I am not sure about that price") opens every price in that sentence and in the sentence
 * before it, totals included, with one question each. No word order, speaker or row boundary is read; a correction is
 * never kept as a priced row. */
const DOUBT = new RegExp(W(String.raw`more\s+like|(?:make\s+(?:it|that)|call\s+it)(?=[\s,]+(?:${NUMBER}))|actually|instead|or\s+rather|not\s+sure|unsure|hang\s+on|sorry|wait|(?:let\s+me|i['’]?ll|i\s+will|need\s+to|have\s+to)\s+check(?=\s+(?:that|it|this)(?![\p{L}])|\s+(?:the|my|on\s+(?:the|that))\s+(?:price|prices|figure|figures|sheet|rate|cost|quote|numbers?|book|notes?)(?![\p{L}])|[\s,]*(?:[.!?;]|$))|(?:cancel|scrap|forget)\s+(?:that|it)|not\s+${NUMBER}|(?:yes|yeah|yep|no|nah|nope)[\s,.!…-]+${NUMBER}`), "iu");
const SAID_MONEY = /(?<![£\d.,])(?:\d[\d,.]*\s*(?:pounds?|quid))(?![\p{L}])[^.!?;\n£]{0,20}?(?<![\p{L}])(?:total|all\s+in|all\s+told|altogether|for\s+(?:the\s+)?(?:whole\s+)?(?:job|lot|room)|for\s+everything)(?![\p{L}])/iu;
const DOUBT_ONLY = /not\s+sure|unsure|check/iu;
const SENTENCE_STOP = /[.!?;\n]/u;
/** [start, end) of each sentence; a decimal point ("£12.50") does not end one. */
function sentences(text: string): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!SENTENCE_STOP.test(text[i]!) || text[i] === "." && /\d/u.test(text[i - 1] ?? "") && /\d/u.test(text[i + 1] ?? "")) continue;
    out.push([start, i + 1]); start = i + 1;
  }
  if (start < text.length) out.push([start, text.length]);
  return out;
}
/** The spans to open: for each sentence with a cue, its region runs from the sentence before it to its end. A region
 * opens only when a price (a row's, a room's or the whole job's) was said in it before the cue: a correction the readers
 * already applied ("Fit door £100, make that £200") leaves no price before the cue, so nothing opens. */
function hotSpans(text: string, said: readonly number[]): (at: number) => boolean {
  const all = sentences(text), regions: [number, number][] = [];
  all.forEach(([start, end], index) => {
    const cue = DOUBT.exec(text.slice(start, end));
    if (!cue) return;
    const from = index > 0 ? all[index - 1]![0] : start, before = start + cue.index;
    // Both prices still standing (one before the cue, one after it in its sentence), or a doubt said about a price.
    // Round 5 P1-1: a said total the readers kept as no row's price ("160 pounds for the whole job") counts too.
    const priceBefore = said.some(at => at >= from && at < before) || SAID_MONEY.test(text.slice(from, before));
    if (priceBefore && (DOUBT_ONLY.test(cue[0]) || said.some(at => at >= before && at < end))) regions.push([from, end]);
  });
  return at => regions.some(([from, end]) => at >= from && at < end);
}
const pricedAt = (text: string, lines: readonly Row[], totals: readonly Span[]) => [
  ...lines.flatMap(line => { const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence); return price ? [price.start] : []; }),
  ...totals.map(span => span.start)];
function phraseRows(text: string, lines: readonly Row[]): Open[] {
  const starts = nextStarts(text, lines);
  const priced = new Set(lines.flatMap(line => { const span = spanOf(line.unitPricePence); return span ? [span.start] : []; }));
  let last = false, lastPence: number | null = null, lastOpen = false;
  return lines.map(line => {
    const price = line.unitPricePence.value === null ? null : spanOf(line.unitPricePence);
    // Round 3 P1-1: a row whose price an earlier pass already left open (an unsure figure) still owns the change said
    // after it: "Fit the door £100 [unsure]. More like £120" opens £120 too, never keeps it as more work.
    if (!price) { const words = spanOf(line.description); if (words && !isReaction(text.slice(words.start, words.end))) { lastOpen = line.unitPricePence.value === null; last = false; lastPence = null; } return false; }
    const reaction = reactionRow(text, line);
    if (reaction && lastOpen && !last) { lastOpen = false; return "changed"; }
    // Round 4 P1-3: a reaction to a £ figure that is no row's price (a whole-job or room total) changes that total, so
    // its figure is not more work.
    if (reaction) { const words = spanOf(line.description)!, before = lastPoundBefore(text, words.start); if (before >= 0 && !priced.has(before)) return "changed"; }
    if (!reaction) lastOpen = false;
    // Round 2 P1-4: "Fit the door £100. Yeah, £100." The kept price said again is not a second charge.
    if (reaction && !last && lastPence !== null && line.unitPricePence.value === lastPence) return "repeat";
    const open = reaction && last || changedAfter(text, price, nextAfter(starts, price.end - 1, text), rowWords(text, line.description, price), line.unitPricePence.value);
    if (!reaction || !open) { last = open; lastPence = line.unitPricePence.value; }
    return open ? "changed" : false;
  });
}
/** The phrase reading (rounds 1-4) plus the round 5 backstop: no correction ever leaves both prices kept. */
function openRows(text: string, lines: readonly Row[], totals: readonly Span[] = []): Open[] {
  const hot = hotSpans(text, pricedAt(text, lines, totals));
  return phraseRows(text, lines).map((open, index) => {
    if (open) return open;
    const price = lines[index]!.unitPricePence.value === null ? null : spanOf(lines[index]!.unitPricePence);
    return price && hot(price.start) ? "changed" : false;
  });
}
export const repeatQuestion = (said: string) =>
  `The price “${said.trim().slice(0, 80)}” repeats the price said just before it. It is not counted twice; is this one more piece of work?`;
/** Round 2 P2-6: Q137's "You said … with no pounds. Is that £N for “row”?" about a price now opened asks nothing. */
const bareAsk = (question: string, row: string, pence: number | null) => {
  const ask = /^You said “[^”]*” with no pounds\. Is that £((?:\d{1,3}(?:,\d{3})+|\d+)) for “(.*)”\?$/su.exec(question);
  return !!ask && pence !== null && Number(ask[1]!.replace(/,/gu, "")) * 100 === pence && ask[2]!.trim() === row.trim();
};
/** Round 3 P2-9: the VAT check about a row whose price is now open no longer says the price is kept. */
const VAT_KEPT = "The price is kept as said; VAT is not added or taken off.";
const vatOpened = (question: string, said: readonly string[]) => question.startsWith("Confirm VAT: you said “") && question.endsWith(VAT_KEPT)
  && said.some(figure => new RegExp(`${figure.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\d,.]*\\d)`, "u").test(question)) ? `${question.slice(0, -VAT_KEPT.length)}That price is left open for you to set; VAT is not added or taken off.` : question;
/** Round 4 P2-5: "Check “Fit three doors”: £300 is kept as the price for the whole line" no longer holds once that
 * row's price is open (its own question asks for the price), so it is dropped. */
const KEPT_CHECK = /^Check “([^”]*)”: .*(?<![\p{L}])kept(?![\p{L}])/su;
const keptCheckFor = (question: string, opened: readonly string[]) => {
  const named = KEPT_CHECK.exec(question)?.[1]?.trim().toLowerCase();
  return !!named && opened.some(description => { const own = description.trim().toLowerCase(); return !!own && (named.startsWith(own) || own.startsWith(named)); });
};
/** Round 2 P2-7: a room or whole-job price changed or questioned straight after it. */
const TOTAL_TAIL = /^[\s,]*(?:all\s+in|in\s+total|all\s+told|altogether|for\s+(?:the\s+)?(?:whole\s+)?(?:job|lot|room)|for\s+everything)(?![\p{L}])/iu;
// Round 5 narrowing: a room or whole-job total in a sentence with a cue, or just before one, is opened too.
function phraseSaid(text: string, span: Span, starts: readonly number[], pence: number): boolean {
  // Round 3 P1-6: the scan starts after the total's own words ("£500 all in. Not sure about that price").
  const tail = TOTAL_TAIL.exec(text.slice(span.end, span.end + 60));
  const from = tail ? { start: span.start, end: span.end + tail[0].length } : span;
  return changedAfter(text, from, nextAfter(starts, from.end - 1, text), "", pence);
}
function changedSaid(text: string, span: Span, lines: readonly Row[], totals: readonly Span[], pence: number): boolean {
  if (phraseSaid(text, span, nextStarts(text, lines), pence)) return true;
  // Round 5 P2-7: the readers keep one citation for a total said twice, so each later saying (within reach) counts too.
  const said = text.slice(span.start, span.end), again: number[] = [];
  for (let at = span.start, seen = 0; at >= 0 && at - span.start <= REACH * 2 && seen < 4; at = text.indexOf(said, at + 1), seen++) again.push(at);
  const hot = hotSpans(text, [...pricedAt(text, lines, totals), ...again]);
  return again.some(hot);
}
function nextAfter(starts: readonly number[], at: number, text: string): number {
  let low = 0, high = starts.length;
  while (low < high) { const mid = (low + high) >> 1; if (starts[mid]! <= at) low = mid + 1; else high = mid; }
  return low < starts.length ? starts[low]! : text.length;
}

/** Capture reader: opens each row whose price is changed or questioned straight after it, with one question each. */
export function openChangedPriceProposal(text: string, proposal: JobRecordProposal): JobRecordProposal {
  if (!CUE.test(text)) return proposal;
  const total = proposal.wholeJobPrice ? spanOf(proposal.wholeJobPrice) : null;
  const totals = total ? [total] : [];
  const open = openRows(text, proposal.lines, totals);
  const totalChanged = !!total && changedSaid(text, total, proposal.lines, totals, proposal.wholeJobPrice!.pence);
  if (!open.some(Boolean) && !totalChanged) return proposal;
  const inferred = { kind: "inferred" as const, note: "A human must resolve the source ambiguity" };
  const dropped = proposal.lines.filter((_, index) => open[index]);
  // Round 3 P1-5: a bare-amount question stays while a kept row still has that description and figure.
  const kept = proposal.lines.filter((_, index) => !open[index]);
  const questions = proposal.questions.filter(item => !dropped.some(line => bareAsk(item.question.value, line.description.value, line.unitPricePence.value))
    || kept.some(line => bareAsk(item.question.value, line.description.value, line.unitPricePence.value)))
    .filter(item => !keptCheckFor(item.question.value, dropped.map(line => line.description.value)));
  const lines = proposal.lines.map((line, index) => {
    if (!open[index]) return line;
    const price = spanOf(line.unitPricePence)!, said = text.slice(price.start, price.end);
    questions.push({ question: { value: open[index] === "repeat" ? repeatQuestion(said) : changedQuestion(said), provenance: inferred } });
    return { ...line, unitPricePence: opened() } as typeof line;
  });
  // Review P2-4: a stated whole-job total was checked against the rows as first said; with a row open (or the total
  // itself questioned) it no longer stands, so it is dropped and asked.
  const saidOpen = proposal.lines.flatMap((line, index) => { const span = open[index] ? spanOf(line.unitPricePence) : null; return span ? [text.slice(span.start, span.end)] : []; });
  for (const [index, item] of questions.entries()) { const value = vatOpened(item.question.value, saidOpen); if (value !== item.question.value) questions[index] = { ...item, question: { ...item.question, value } }; }
  const { wholeJobPrice: _, ...rest } = proposal;
  if (total) questions.push({ question: { value: totalChanged ? changedQuestion(text.slice(total.start, total.end)) : totalQuestion(text.slice(total.start, total.end)), provenance: inferred } });
  return { ...rest, lines, questions } as JobRecordProposal;
}

/** Reader A: the same for its lines. */
export function openChangedPriceUnderstanding<T extends JobUnderstanding>(text: string, understanding: T): T {
  if (!CUE.test(text)) return understanding;
  const total = understanding.wholeJobPrice;
  const totals = [...understanding.areaPrices.map(price => price.provenance.span), ...total ? [total.provenance.span] : []];
  const open = openRows(text, understanding.lines, totals);
  const areaChanged = understanding.areaPrices.map(price => changedSaid(text, price.provenance.span, understanding.lines, totals, price.pence));
  const totalChanged = !!total && changedSaid(text, total.provenance.span, understanding.lines, totals, total.pence);
  if (!open.some(Boolean) && !areaChanged.includes(true) && !totalChanged) return understanding;
  const questions: T["questions"] = understanding.questions.filter(item => item.lineIndex === undefined || !open[item.lineIndex]
    || !bareAsk(item.text, understanding.lines[item.lineIndex]!.description.value, understanding.lines[item.lineIndex]!.unitPricePence.value))
    .filter(item => !keptCheckFor(item.text, understanding.lines.filter((_, index) => open[index]).map(line => line.description.value)));
  const ask = (item: T["questions"][number]) => { if (questions.length < 200) questions.push(item); };
  const lines = understanding.lines.map((line, lineIndex) => {
    if (!open[lineIndex]) return line;
    const price = spanOf(line.unitPricePence)!, said = text.slice(price.start, price.end);
    ask({ text: open[lineIndex] === "repeat" ? repeatQuestion(said) : changedQuestion(said), lineIndex });
    return { ...line, priceBasis: "none" as const, unitPricePence: opened() };
  });
  // Round 2 P2-7: a room price questioned straight after it is not offered.
  const areaPrices = understanding.areaPrices.filter((price, index) => {
    if (!areaChanged[index]) return true;
    ask({ text: changedQuestion(text.slice(price.provenance.span.start, price.provenance.span.end)), areaKey: price.areaKey });
    return false;
  });
  const anyOpen = open.some(Boolean);
  const saidOpen = understanding.lines.flatMap((line, index) => { const span = open[index] ? spanOf(line.unitPricePence) : null; return span ? [text.slice(span.start, span.end)] : []; });
  for (const [index, item] of questions.entries()) { const value = vatOpened(item.text, saidOpen); if (value !== item.text) questions[index] = { ...item, text: value }; }
  if (total && (anyOpen || totalChanged)) ask({ text: totalChanged ? changedQuestion(text.slice(total.provenance.span.start, total.provenance.span.end)) : totalQuestion(text.slice(total.provenance.span.start, total.provenance.span.end)) });
  return { ...understanding, lines, areaPrices, wholeJobPrice: total && !anyOpen && !totalChanged ? total : null, questions };
}
