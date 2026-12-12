// XM-5 (8 Dec 2026 cross-model stress test): a minimum charge, an insurance excess or a deposit is never saved as the
// price of the work. Both readers hold such an amount open and ask; no figure is ever worked out.
//   "Fix a dripping tap at the let on Mill Road, my minimum charge is sixty pounds, should only be twenty minutes though"
//   "Insurer pays the lot bar the excess, that's three hundred pounds and the tenant pays that"
//   "Patch plaster the hallway, two hundred and thirty pounds, take off the first hundred for the excess"
//   "Door lock change, thirty five pounds, and they've paid me a ten pound deposit on that already"
type Amount = { text: string; index: number; pence: number | null };
export type MinimumChargeHold = { priceStart: number; priceEnd: number; pence: number; question: string };

type Kind = "minimum" | "excess" | "deposit";
const reason: Record<Kind, string> = {
  minimum: "sounds like your minimum charge, not the price of this work",
  excess: "sounds like an insurance excess or the part the insurer doesn't pay, not the price of the work",
  deposit: "sounds like a deposit, not the price of the work",
};

// Before the amount, in its own clause: "my minimum charge is", "minimum call-out is", "minimum's", "the excess, that's",
// "insurer pays everything above the first", "a deposit of", "deposit is".
// Desktop review P1-4: compound labels ("minimum call-out charge is") and a colon ("minimum charge: £60") too.
// #1365 desktop review round 6 P1-1: a room said between ("my minimum charge for the bathroom is £100") too.
const minimumBefore = /\b(?:minimum|min(?=['’]s|\s*:|\s+(?:is|was|of|charge|call[\s-]?out|fee)\b))(?:\s+(?:call[\s-]?out|charge|fee|price|job)){0,2}(?:\s+(?:for|on|in)\s+(?:the|this|that|your|their|his|her|a)\s+[\p{L}-]+(?:\s+[\p{L}-]+)?)?(?:['’]s|\s*[:\u2013\u2014-]|\s+(?:is|was|of|would\s+be|will\s+be|being))?(?:\s+(?:just|only|about|around))?\s*$/iu;
// "their excess is", "your excess's", "the excess, that's", "excess which is" hold on their own; a plain "the excess" is also
// plain English ("Trim the excess £45"), so it needs insurance words in the sentence.
// #1365 desktop review round 4 P1-2: a qualified label anywhere before the amount ("with an insurance excess of £250").
// #1365 desktop review round 5 P1-3: a room said between ("the insurance excess for the bathroom is £250") too.
const excessBefore = /\b(?:(?:their|your|his|her|my|our|insurance|policy|claim)\s+excess(?:\s+(?:for|on|in)\s+(?:the|this|that|your|their|his|her)\s+[\p{L}-]+(?:\s+[\p{L}-]+)?)?(?:['’]s|\s+(?:is|was|of|being))?|excess\s*,?\s*(?:that['’]?s|which\s+is))\s*(?:just|only|about|around)?\s*$/iu;
const plainExcessBefore = /\b(?:the|an?)\s+excess(?:['’]s|\s+(?:is|was|of|being))?\s*(?:just|only|about|around)?\s*$/iu;
// A clause that is only the excess: "Excess £250.", "Insurance excess: £250", "Policy excess of £250".
const bareExcess = /^\s*(?:(?:the|their|your|his|her|an?)\s+)?(?:(?:insurance|policy|claim)\s+)?excess(?:['’]s|\s*:|\s+(?:is|was|of|being))?\s*(?:just|only|about|around)?\s*$/iu;
const firstBefore = /\b(?:above|over|after|beyond|bar|except(?:\s+for)?|apart\s+from|minus|less|take\s+off|knock\s+off)\s+(?:the\s+)?first\s*$/iu;
const depositBefore = /\bdeposit(?:['’]s|\s+(?:is|was|of|will\s+be|would\s+be))?(?:\s+(?:just|only|about|around))?\s*$/iu;
// After the amount: "sixty pound minimum", "£300 excess", "a ten pound deposit", "£100 up front".
// #1365 desktop review round 3 P2-6: "the excess soil" is spare material, not an insurance excess.
const material = String.raw`(?!\s+(?!(?:is|was|applies|apply|payable|due|owed|owing|paid|of|and|on|for|to|that|which|then|so|but|payment|fee|charge|amount|figure|they|he|she|we|i|you|it|as|already|first)\b)[\p{L}])`;
// #1365 desktop review round 4 P1-3: "£60 is my minimum charge" links the amount to the minimum too.
const minimumAfter = /^\s*(?:pounds?|quid|squid)?\s*(?:(?:is|was|['’]s)\s+(?:just\s+|only\s+)?(?:my|our|the|your|their)\s+)?(?:minimum|min)\b/iu;
// #1365 desktop review round 3 P1-3: a qualified label after the amount ("£250 insurance excess") too.
// #1365 desktop review round 6 P1-3: "£250 is the insurance excess" too.
const excessAfter = new RegExp(String.raw`^\s*(?:pounds?|quid)?\s*(?:(?:is|was|['’]s)\s+(?:just\s+|only\s+)?(?:the|their|your|my|our|an?)\s+)?(?:(?:insurance|policy|claim)\s+)?(?:excess\b|(?:for|towards?|on)\s+the\s+(?:(?:insurance|policy)\s+)?excess\b)${material}`, "iu");
const depositAfter = /^\s*(?:pounds?|quid)?\s*(?:deposit\b|up[\s-]?front\b|in\s+advance\b)/iu;
// A price followed in its own sentence by taking an excess off it: "£230, take off the first hundred for the excess".
// Only straight after the price: "£18,500, and the insurer's paying all of that less a £500 excess" keeps the price.
// Desktop review P1-2: taking an amount off "for the excess" says it on its own; no insurance word is needed. "Take away the
// excess pipework" never says "for the excess".
// #1365 desktop review round 3 P1-4: a decimal point inside the deduction ("take off £100.00") is not a sentence end.
const excessDeductedFor = new RegExp(String.raw`^\s*(?:pounds?|quid)?\s*,?\s*(?:then\s+|and\s+)?(?:take|knock|minus|deduct|subtract)\b(?:[^.!?;]|\.(?=\d)){0,50}\b(?:for|as)\s+(?:the|their|your|his|her|an?)\s+(?:insurance\s+|policy\s+)?excess\b${material}`, "iu");
const excessDeductedAfter = new RegExp(String.raw`^\s*(?:pounds?|quid)?\s*,?\s*(?:then\s+|and\s+)?(?:take|knock|minus|deduct|subtract)\b(?:[^.!?;]|\.(?=\d)){0,50}\bexcess\b${material}`, "iu");
// The builder says the minimum is the price: "my minimum charge is £75 and that's the price", "we'll bill the minimum",
// "changing the tap washer will just be the minimum". Then the minimum is not held.
// #1365 desktop review round 3 P1-1: the work must be what is said to be the minimum; "That is just the minimum", "that'll
// only be the minimum" or "it's the minimum" restate the minimum and never settle the price.
const minimumIsPrice = /\b([\p{L}]+)(?:\s+(?:will|is)|['’](?:ll|s))\s+(?:just\s+|only\s+)?(?:be\s+)?(?:the|my|our)\s+minimum\b(?!\s+(?:charge|call[\s-]?out|fee)\s+(?:is|of))|(?<!\b(?:won['’]?t|not|don['’]?t|never|wouldn['’]?t|can['’]?t|shan['’]?t|not\s+going\s+to|no\s+need\s+to|shouldn['’]?t)\s+(?:be\s+)?)\b(?:bill|charge|invoice)\s+(?:you\s+|them\s+|her\s+|him\s+)?(?:just\s+)?(?:the|my|our)\s+minimum\b/giu;
// #1365 desktop review round 4 P1-1: "That amount is just the minimum" restates it too.
const restated = /^(?:that|this|it|which|what|there|thats|its|whats|minimum|charge|fee|call[\s-]?out|price|amount|figure|sum|total|cost|rate|one|pounds?|quid|squid|grand|pence|p)$/iu;
const saysMinimumIsPrice = (said: string) => [...said.matchAll(minimumIsPrice)].some(match => !match[1] || !restated.test(match[1]));
const priceSaid = /\bthat['’]?s\s+(?:the|my|your|our)\s+price\b/iu;
// #1365 desktop review round 7: a conservative rule replaces chasing each new phrasing. An amount whose own clause (between
// commas or sentence ends) names an excess is held whenever the sentence has an insurance word or the excess is someone's
// ("his excess", "Insurance excess will be £250 in total", "£250 insurance excess in total"). "Trim the excess £45" keeps.
const excessWord = /\bexcess\b/iu;
const ownedExcess = /\b(?:their|your|his|her|my|our|insurance|policy|claim)\s+excess\b/iu;
// A minimum is the price only on an affirmative statement: any negation, waiver or question in that window keeps it held
// ("I've decided not to charge the minimum", "Should I charge the minimum?").
const notAffirmed = /\b(?:not|never|no|nothing|without|waive[ds]?|waiving|free|unless|if|whether|should|maybe|might|perhaps)\b|n['’]t\b|\?/iu;
// The pause-comma fallback only for a money label ("my minimum charge, sixty pounds"), never "two coats minimum, £250".
const moneyMinimum = /\b(?:minimum|min)\s+(?:call[\s-]?out|charge|fee|price)\b/iu;
// #1365 desktop review round 8 P1-3: the next sentence names the amount as one ("£100. That's just the deposit.").
const nextNames = /^\s*(?:that|this|it|which)(?:['’]s|\s+(?:is|was|will\s+be|['’]ll\s+be))\s+(?:just\s+|only\s+)?(?:the|a|an|my|our|your|their|his|her)\s+(?:(?:insurance|policy|claim)\s+)?(minimum|min|excess|deposit)\b/iu;
// #1365 desktop review round 8 P2-4: "£800 including the insurance excess" is a price that covers the excess, not the excess.
// #1365 desktop review round 9 P2-5: "which includes", "inclusive of", "covers" too; round 10 P2-4: "the excess is included".
const coversExcess = /\b(?:including|includes|included|inclusive\s+of|covers|covering|inc|incl|plus|excluding|exc|excl|with|without|on\s+top\s+of|as\s+well\s+as|after|before|less|minus)\b[^,]{0,30}\bexcess\b|\bexcess\s+(?:is\s+|are\s+|was\s+)?(?:included|covered|inclusive|in\s+(?:there|it|that))\b/iu;
const excessNear = (before: string, after: string) => {
  const ahead = /\bexcess\b/iu.exec(after), behind = [...before.matchAll(/\bexcess\b/giu)].at(-1);
  const between = (gap: string) => gap.length <= 30 && !/\b(?:and|but|while|whereas|plus)\b/iu.test(gap);
  return !!ahead && between(after.slice(0, ahead.index)) || !!behind && between(before.slice(behind.index + behind[0].length));
};
const insurer = /\b(?:insurer|insurers|insurance|insured|claim|policy|loss\s+adjuster|tenant\s+pays|landlord\s+pays)\b/iu;

// A question never passes the 500-character cap; the quoted words are trimmed to fit (never on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Minimum charges, insurance excesses and deposits said as amounts. */
export function minimumChargeHolds(text: string, readAmounts: (value: string) => Amount[]): MinimumChargeHold[] {
  if (text.length > 50_000 || !/\b(?:minimum|min|excess|deposit|up[\s-]?front|in\s+advance|first)\b/iu.test(text)) return [];
  const found = readAmounts(text);
  // Desktop review P1-1: a new line ends a sentence, and a decimal point ("£250.00 excess") never does.
  // #1365 desktop review round 3 P1-2: a semicolon or carriage return ends it too, as the draft reader splits there.
  const stops = [...text.matchAll(/[!?;\n\r]|\.(?!\d)|(?<!\d)\./gu)].map(match => match.index);
  const holds: MinimumChargeHold[] = [];
  let stop = 0;
  let lastEnd = 0;
  for (const amount of found) {
    const end = amount.index + amount.text.length, previousEnd = lastEnd;
    lastEnd = end;
    if (amount.pence === null) continue;
    while (stop < stops.length && stops[stop]! < amount.index) stop += 1;
    const sentenceStart = Math.max(stop ? stops[stop - 1]! + 1 : 0, amount.index - 200);
    const sentenceEnd = Math.min(stops[stop] ?? text.length, end + 200);
    const before = text.slice(sentenceStart, amount.index);
    // The clause the amount is said in, back to the last comma; "the excess, that's £300" also looks one comma further.
    const lastComma = before.lastIndexOf(",");
    const clause = before.slice(lastComma + 1);
    const twoClauses = before.slice(before.lastIndexOf(",", lastComma - 1) + 1);
    const after = text.slice(end, Math.min(end + 60, sentenceEnd));
    const sentence = text.slice(sentenceStart, sentenceEnd);
    let kind: Kind | undefined;
    // Desktop review P1-3: only the amount's own sentence, or the next ("Our minimum charge is £75. Changing the tap washer
    // will just be the minimum."), can say the minimum is the price; "just the minimum" alone never does ("my minimum
    // charge is £60. That's just the minimum.").
    // #1365 desktop review round 5 P1-5: "my minimum charge, sixty pounds": a pause comma with nothing after it reads the
    // clause before.
    // #1365 desktop review round 8 P1-2: the clause runs on past the whole amount ("£1,000 is his insurance excess").
    const ownClause = clause + amount.text + text.slice(end, sentenceEnd).split(",")[0];
    if (minimumBefore.test(clause) || minimumAfter.test(after)
      || !/\p{L}/u.test(clause) && moneyMinimum.test(twoClauses) && minimumBefore.test(twoClauses.replace(/,\s*$/u, ""))) {
      // #1365 desktop review round 8 P1-1: the window keeps its closing "?" ("Can I charge the minimum?").
      const window = text.slice(sentenceStart, Math.min((stops[stop + 1] ?? text.length) + 1, sentenceEnd + 300));
      kind = (saysMinimumIsPrice(window) || priceSaid.test(sentence)) && !notAffirmed.test(window) ? undefined : "minimum";
    }
    // #1365 desktop review round 11 P2-5: the excess must sit next to the amount (30 characters, no "and"/"but" between):
    // "£800 and the insurance excess is separate" is a price beside an excess.
    else if (excessNear(clause, text.slice(end, sentenceEnd).split(",")[0]!) && !coversExcess.test(text.slice(end, sentenceEnd).split(",")[0]!) && (insurer.test(sentence) || ownedExcess.test(ownClause))) kind = "excess";
    else if (excessBefore.test(twoClauses) || excessAfter.test(after) || bareExcess.test(clause)
      || (plainExcessBefore.test(twoClauses) && insurer.test(sentence))
      || (firstBefore.test(clause) && insurer.test(sentence))
      || excessDeductedFor.test(text.slice(end, sentenceEnd))
      || (excessDeductedAfter.test(text.slice(end, sentenceEnd)) && insurer.test(sentence))) kind = "excess";
    else if (depositBefore.test(clause) || depositAfter.test(after)) kind = "deposit";
    if (!kind) {
      const named = stops[stop] !== undefined && end <= stops[stop]! && /^[\s.!?;]*$/u.test(text.slice(end, stops[stop]! + 1))
        ? nextNames.exec(text.slice(stops[stop]! + 1, (stops[stop + 1] ?? text.length) + 1)) : null;
      if (named) kind = /^min/iu.test(named[1]!) ? "minimum" : (named[1]!.toLowerCase() as Kind);
    }
    if (!kind) continue;
    holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence,
      // The question quotes only the held amount's own words, never another amount: a quote that covers a later amount
      // would remove that amount's own "Which work is this price for?" question.
      question: fitQuestion(text.slice(Math.max(sentenceStart + before.length - twoClauses.length, previousEnd), end).replace(/^[\s,;:]+/u, "").trim(), `”. ${amount.text.trim().slice(0, 80)} ${reason[kind]}. Confirm the price before quoting.`) });
  }
  return holds;
}

/** Opens each line whose price is a held amount (holds are in text order); asks each hold's question once. */
export function applyMinimumChargeHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly MinimumChargeHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<MinimumChargeHold>();
  const out = lines.map(line => {
    const { value, provenance } = line.unitPricePence;
    const span = provenance.kind === "extracted" ? provenance.span : undefined;
    if (value === null || !span) return line;
    let low = 0, high = holds.length;
    while (low < high) { const middle = (low + high) >> 1; if (holds[middle]!.priceEnd <= span.start) low = middle + 1; else high = middle; }
    for (let at = low; at < holds.length && holds[at]!.priceStart < span.end; at += 1) {
      if (holds[at]!.pence === value) { asked.add(holds[at]!); return open(line); }
    }
    return line;
  });
  return { lines: out, questions: holds.filter(hold => asked.has(hold)).map(hold => hold.question) };
}

/** Desktop review P1-5: a room or whole-job total read from a held amount (same words, same value) is held too. */
export function isMinimumChargeHeld(holds: readonly MinimumChargeHold[], pence: number,
  provenance: { kind: string; span?: { start: number; end: number } }): MinimumChargeHold | undefined {
  const span = provenance.kind === "extracted" ? provenance.span : undefined;
  return span ? holds.find(hold => hold.pence === pence && hold.priceStart < span.end && hold.priceEnd > span.start) : undefined;
}

type Placed = { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } };
/** #1365 desktop review round 3 P1-5: Reader B also places bare figures ("Insurance excess is 250 in total for the bathroom")
 * that the amount reader leaves out, so its own extracted prices are read as amounts too. */
export function readingPlaced(read: (value: string) => Amount[], placed: readonly Placed[]): (value: string) => Amount[] {
  return value => {
    const found = read(value);
    const extra = placed.flatMap(price => {
      const span = price.provenance.kind === "extracted" ? price.provenance.span : undefined;
      if (price.value === null || !span || span.end > value.length
        || found.some(amount => amount.index < span.end && amount.index + amount.text.length > span.start)) return [];
      return [{ text: value.slice(span.start, span.end), index: span.start, pence: price.value }];
    });
    return extra.length ? [...found, ...extra].sort((a, b) => a.index - b.index) : found;
  };
}
