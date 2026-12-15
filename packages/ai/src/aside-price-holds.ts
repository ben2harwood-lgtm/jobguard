// XM-9 (8 Dec 2026 cross-model stress test): an amount said as an aside is never saved as the price of the work.
// Both readers hold it open and ask; no figure is ever worked out.
//   bundle offer: "Fit the new deadlock, £110. If they take a second one as well I'll do both for one ninety."
//   done or free: "I've put the first fix in already, that was £360", "Fixed the shed door earlier, ten pounds, on the house"
//   base rate:    "Weekend call-out rate is double the weekday, which is ninety pounds"
//   cut off:      "new cooker circuit three hundred and [inaudible] five pounds"
//   included:     "two metres at forty a metre, eighty pounds, but the flue's included in the boiler price"
//   superseded:   "£260, that's the early bird price until the end of March, after that it goes up to three hundred"
type Amount = { text: string; index: number; pence: number | null };
// pence is null only for a cut-off amount the amount reader couldn't read: any price saved on that span is held.
export type AsidePriceHold = { priceStart: number; priceEnd: number; pence: number | null; question: string };

type Kind = "bundle" | "done" | "free" | "base" | "cut" | "included" | "superseded";
const reason: Record<Kind, string> = {
  bundle: "may change with the offer for doing more than one",
  done: "sounds like work already done, not work in this quote",
  free: "sounds like work you aren't charging for",
  base: "sounds like the normal rate the weekend or out-of-hours price is worked from, not this job's price",
  cut: "was partly inaudible",
  included: "sounds like part of another price, not a separate charge",
  superseded: "sounds like a price that changes before the work starts",
};

// "If they take a second one as well I'll do both for one ninety", "if you book the bedroom too, both for £600".
// Found in two linear steps (an "if they/you" within the next 160 characters and at most one sentence on, then
// "both for" in its own sentence), never one backtracking pattern: "£5 if we " repeated 5,000 times stays fast.
const offerIf = /\bif\s+(?:they|you|she|he|we)\b/iu;
const offerFor = /^[^.!?]{0,80}\b(?:both|the\s+two|the\s+pair|all\s+(?:three|four|of\s+them))\s+for\b/iu;
// Desktop review P2-4: only when no other price is said between this amount and the offer ("fit the letterbox £40, fit
// the deadlock £110. If they take a second lock I'll do both for £190" holds the £110, never the £40).
const bundleOffer = (after: string, nextAmountAt: number) => {
  const at = after.slice(0, 160).search(offerIf);
  return at >= 0 && at < nextAmountAt && (after.slice(0, at).match(/[.!?]/gu)?.length ?? 0) <= 1 && offerFor.test(after.slice(at, at + 100));
};
// The amount follows "that was", or a clause saying the work is done or happened earlier.
// "Fixed the shed door earlier," counts; "she's got it already," (the customer has the material) does not.
// Desktop review P1-3: "Fixed the tap last week for twenty-five quid" ("for" after the time) counts too.
const doneBefore = /(?:\bthat\s+(?:was|were|came\s+to)\s*$|\b(?:is|are|was|were|been|all)\s+done\s*,?\s*$|\b(?:done|did|fitted|fixed|finished|sorted|replaced|painted|cut|put)\b(?:\s+[\p{L}'’-]+){0,4}?\s+(?:already|earlier|yesterday|last\s+week)\s*,?\s*(?:for\s+)?$)/iu;
// Desktop review P1-3: the other word order, "I've already done the first fix, that's £2,100": the completion is said in
// the clause before, and the amount's own clause is only "that's", "that was", "it was" or "which cost".
const doneAhead = /\b(?:i['’]?ve|we['’]?ve|they['’]?ve|i|we|they|he['’]?s|she['’]?s)\s+(?:already|just)\s+(?:done|did|fitted|fixed|finished|sorted|replaced|painted|put\s+in|had)\b[^.!?;,]{0,60},?\s*$/iu;
// Codex round 3 P1-1: the item said first ("Isolation valve already done, that's £16") or the completion said straight
// ("Just fixed the tap, £16").
const doneItemFirst = /(?:^|[,;:])\s*(?:(?:i['’]?ve|we['’]?ve|they['’]?ve|i|we|they)\s+)?(?:[\p{L}'’-]+\s+){0,4}?(?:already|just)\s+(?:been\s+)?(?:done|did|fitted|fixed|finished|sorted|replaced|painted|put\s+in)\b[^.!?;,]{0,60},?\s*$/iu;
const onlyThatWas = /^\s*(?:that['’]?s|that\s+(?:was|were|came\s+to)|it\s+was|which\s+(?:was|cost))?\s*$/iu;
// "ten pounds, on the house", "£20 free of charge", "£15, no charge".
// Codex round 3 P1-4: with "that's" or "it's" between ("£12.50, that's free of charge").
const freeAfter = /^(?:(?:that['’]?s|that\s+is|it['’]?s|it\s+is|which\s+is|they['’]?re|they\s+are)\s+)?(?:on\s+the\s+house|free\s+of\s+charge|for\s+free|no\s+charge)\b/iu;
// "Throw in the seat, £30" points forward. Only a reference back ("£30, I'll throw that in")
// waives the preceding price, not "fit the tap for £60, I'll throw in the seat".
const freeBefore = /\b(?:free\s+of\s+charge|on\s+the\s+house|throw\s+(?:(?:that|it|those|them)\s+in|in\b[^,;]{0,60}))(?:\s+at)?\s*,?\s*$/iu;
const thrownInAfter = /^(?:(?:i|we)(?:['’]?ll|\s+will)\s+)?throw\s+(?:that|it|those|them)\s+in\b/iu;
const waivedAfter = (rest: string) => {
  const words = rest.replace(/^\s*(?:pounds?|quid)?\s*,?\s*(?:(?:but|and)\s+)?/iu, "");
  return freeAfter.test(words) || thrownInAfter.test(words);
};
// "double the weekday, which is £90", "twice the normal rate of £45", "time and a half the usual, £60".
const baseBefore = /\b(?:double|twice|triple|time\s+and\s+a\s+half)\s+(?:of\s+)?(?:the|my|our)\s+(?:weekday|normal|usual|standard|day)(?:\s+(?:rate|price|charge|call[\s-]?out))?\s*,?\s*(?:which\s+is|that['’]?s|of|at|being)?\s*$/iu;
// Only a number broken by the gap: "three hundred and [inaudible] five pounds", not "consumer unit [inaudible] £850".
// Codex round 3 P1-3: "two thousand [inaudible] and fifty pounds": a number connector after the gap too.
const cutBefore = /\b(?:hundred|thousand|grand|and|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|\d+)\s*\[\s*(?:inaudible|unclear|crosstalk|indistinct)\s*\]\s*(?:(?:and|&)\s+)?$/iu;
// "…, but the flue's included in the boiler price", "and that's included in the kitchen price".
// Another named price: "…, and the letterplate is included in that" or "…, and the washers are included in the price"
// keep the price, because it is this price that includes them.
const includedAfter = /^[^.!?]{0,40}\b(?:but|and|as)\s+(?:the|that|this|it)(?:['’]s|\s+is|\s+are|\s+was)?\b[^.!?]{0,30}\bincluded\s+in\s+(?:the|my|our|your)\s+(?!(?:price|quote|cost|total|job)\b)(?:[\p{L}-]+\s+){1,2}(?:price|quote|cost|total|job)\b/iu;
// "£260, that's the early bird price …, after that it goes up to three hundred".
const supersededAfter = /^[^.!?]{0,80}\b(?:early[\s-]?bird|goes\s+up\s+to|going\s+up\s+to|rises\s+to)\b/iu;
// Codex round 3 P1-2: the offer's own price ("If they want a second lock, fit both for £190") is held too.
const offerOwn = /\b(?:both|the\s+two|the\s+pair|all\s+(?:three|four|of\s+them))\s+for\s*$/iu;
const cues = /\bthrow\b|\bjust\s+(?:done|did|fitted|fixed|finished|sorted|replaced|painted|put)\b|\bif\s+(?:they|you|she|he|we)\b|\bthat\s+(?:was|were|came)\b|\bdone\b|\bearlier\b|\balready\b|\byesterday\b|\blast\s+week\b|\bon\s+the\s+house\b|\bfree\b|\bno\s+charge\b|\bdouble\b|\btwice\b|\btriple\b|\bhalf\b|\[|\bincluded\b|\bearly[\s-]?bird\b|\bup\s+to\b|\brises\b/iu;

// A question never passes the 500-character cap; the quoted words are trimmed to fit (never on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Amounts said as an aside: a bundle offer, work done or free, a base rate, a cut-off figure, an included part, a changing price. */
export function asidePriceHolds(text: string, readAmounts: (value: string) => Amount[]): AsidePriceHold[] {
  if (text.length > 50_000 || !cues.test(text)) return [];
  const found = readAmounts(text);
  // Desktop review P1-1: a decimal point ("£12.50, free of charge") never ends a sentence; a new line does.
  const stops = [...text.matchAll(/[!?\n]|\.(?!\d)|(?<!\d)\./gu)].map(match => match.index);
  const holds: AsidePriceHold[] = [];
  let stop = 0, lastEnd = 0;
  for (const [index, amount] of found.entries()) {
    const end = amount.index + amount.text.length, previousEnd = lastEnd;
    lastEnd = end;
    while (stop < stops.length && stops[stop]! < amount.index) stop += 1;
    const sentenceStart = Math.max(stop ? stops[stop - 1]! + 1 : 0, amount.index - 200);
    const sentenceEnd = Math.min(stops[stop] ?? text.length, end + 200);
    const before = text.slice(sentenceStart, amount.index);
    const clause = before.slice(before.lastIndexOf(",") + 1);
    const priorClause = before.slice(before.lastIndexOf(",", Math.max(0, before.lastIndexOf(",") - 1)) + 1);
    const after = text.slice(end, Math.min(text.length, end + 250));
    // Codex round 3 P2-5: the words after the amount stop at the next amount.
    const sameSentenceAfter = text.slice(end, Math.min(sentenceEnd, found[index + 1]?.index ?? text.length));
    let kind: Kind | undefined;
    // Desktop review P1-2: the whole bounded lead-in, never a fixed slice ("two thousand [inaudible] fifty pounds").
    if (cutBefore.test(before)) kind = "cut";
    else if (amount.pence === null) continue;
    else if (waivedAfter(sameSentenceAfter)
      || freeBefore.test(text.slice(Math.max(sentenceStart, previousEnd), amount.index))) kind = "free";
    else if (doneBefore.test(clause) || (clause.trim() === "" && doneBefore.test(priorClause))
      || (onlyThatWas.test(clause) && (doneAhead.test(before.slice(0, before.length - clause.length))
        || doneItemFirst.test(before.slice(0, before.length - clause.length))))) kind = "done";
    else if (baseBefore.test(priorClause)) kind = "base";
    else if (includedAfter.test(sameSentenceAfter)) kind = "included";
    else if (supersededAfter.test(sameSentenceAfter)) kind = "superseded";
    else if (offerOwn.test(clause) && offerIf.test(before)) kind = "bundle";
    else if (bundleOffer(after, found[index + 1] ? found[index + 1]!.index - end : Infinity)) kind = "bundle";
    if (!kind) continue;
    holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence,
      // The question quotes only the held amount's own words, never another amount: a quote that covers a later amount
      // would remove that amount's own "Which work is this price for?" question.
      question: fitQuestion(text.slice(Math.max(sentenceStart + before.length - priorClause.length, previousEnd), end).replace(/^[\s,;:]+/u, "").trim(), `”. ${amount.text.trim().slice(0, 80)} ${reason[kind]}. Confirm the price before quoting.`) });
  }
  return holds;
}

/** Opens each line whose price is a held amount (holds are in text order); asks each hold's question once. */
export function applyAsidePriceHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly AsidePriceHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<AsidePriceHold>();
  const out = lines.map(line => {
    const { value, provenance } = line.unitPricePence;
    const span = provenance.kind === "extracted" ? provenance.span : undefined;
    if (value === null || !span) return line;
    let low = 0, high = holds.length;
    while (low < high) { const middle = (low + high) >> 1; if (holds[middle]!.priceEnd <= span.start) low = middle + 1; else high = middle; }
    for (let at = low; at < holds.length && holds[at]!.priceStart < span.end; at += 1) {
      if (holds[at]!.pence === null || holds[at]!.pence === value) { asked.add(holds[at]!); return open(line); }
    }
    return line;
  });
  return { lines: out, questions: holds.filter(hold => asked.has(hold)).map(hold => hold.question) };
}

/** Desktop review P2-7: a room or whole-job total read from a held amount (same words, same value) is held too. */
export function isAsidePriceHeld(holds: readonly AsidePriceHold[], pence: number,
  provenance: { kind: string; span?: { start: number; end: number } }): AsidePriceHold | undefined {
  const span = provenance.kind === "extracted" ? provenance.span : undefined;
  return span ? holds.find(hold => (hold.pence === null || hold.pence === pence) && hold.priceStart < span.end && hold.priceEnd > span.start) : undefined;
}
