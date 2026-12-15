// XM-10 (8 Dec 2026 cross-model stress test, the leftovers): an amount that isn't this customer's price for the work
// is never saved as one. Both readers hold it open and ask; no figure is ever worked out.
//   cancelled: "Garage consumer unit, five hundred pounds. Oh, you're not doing the garage now? Okay cancel that."
//              "Put down the boiler service forty five pounds... actually scrap that, the landlord's using British Gas."
//   paid by:   "The landlord's agent covers the first two hundred pounds of the leak repair"
//   other:     "EV charger install is one thousand four hundred pounds without the grant. For them it's eleven hundred."
//   combined:  "Fix the loose roof tile, a hundred and ten pounds. … hundred and fifty for the pair of jobs"
type Amount = { text: string; index: number; pence: number | null };
export type LeftoverPriceHold = { priceStart: number; priceEnd: number; pence: number; question: string };

type Kind = "cancelled" | "paidBy" | "other" | "combined";
const reason: Record<Kind, string> = {
  cancelled: "sounds like it was cancelled after you said it",
  paidBy: "sounds like money someone else pays, not a price for the work",
  other: "sounds like the price without the grant or discount, not this customer's price",
  combined: "may be replaced by the later price for both jobs",
};

// "Okay cancel that.", "actually scrap that, the landlord's…": a bare "that" or "it", never "cancel that door" (named
// work has its own reading) and never "don't forget that".
const cancelledCue = /(?<!\b(?:don['’]?t|do\s+not|never|not)\s+)\b(?:cancel|scrap|scratch|forget|bin|ditch|drop)\s+(?:that|it)(?=\s*(?:[.,;:!?…]|$|(?:then|please|now|mate|sorry)\b))/iu;
// "The landlord's agent covers the first", "the insurance is paying", "the council puts in up to".
const paidByBefore = /\b(?:landlord|agent|agents|insurer|insurers|insurance|council|housing\s+association|tenant|management\s+company|freeholder|grant|scheme)(?:['’]s)?(?:\s+[\p{L}'’]+){0,2}?\s+(?:covers?|covering|pays?|paying|is\s+paying|are\s+paying|will\s+pay|contributes?|contributing|puts?\s+in|chips?\s+in)(?:\s+(?:for|the\s+first|up\s+to|towards?|the))*\s*$/iu;
// "£1,400 without the grant", "fourteen hundred before the discount".
const otherAfter = /^\s*(?:pounds?|quid)?\s*,?\s*(?:without|before|minus|excluding|not\s+counting)\s+(?:the\s+|their\s+|any\s+)?(?:grant|subsidy|rebate|discount|voucher|scheme)\b/iu;
// "hundred and fifty for the pair of jobs", "£150 for both jobs", "£150 for the two jobs together".
// Read from the words, not the amount reader: "hundred and fifty for the pair of jobs" is often said with no "pounds".
const combinedFor = /\b(?:\d[\d,.]*|hundred|thousand|grand|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|pounds?|quid)\s*,?\s*(?:for|covers?)\s+(?:the\s+)?(?:pair\s+of\s+jobs|both\s+jobs|two\s+jobs|both\s+together|two\s+together)\b/iu;
const cues = /\b(?:cancel|scrap|scratch|forget|bin|ditch|drop)\b|\b(?:covers?|covering|pays?|paying|contribut|puts?\s+in|chips?\s+in)\b|\b(?:without|before|minus|excluding|counting)\b|\bjobs\b|\btogether\b/iu;

const filler = /^(?:pounds?|quid|actually|no|nah|oh|sorry|wait|hang|on|okay|ok|right|um|umm|erm|er|so|then|mate|yeah|well|hmm|just|look|you|know)$/iu;
const onlyFiller = (between: string) => between.split(/(?<=[.!?…])/u).filter(part => !/\?\s*$/u.test(part))
  .join(" ").split(/[^\p{L}'’]+/u).every(word => word === "" || filler.test(word));
// A question never passes the 500-character cap; the quoted words are trimmed to fit (never on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Amounts that aren't this customer's price: cancelled, paid by someone else, the other price, or replaced by a later joint price. */
export function leftoverPriceHolds(text: string, readAmounts: (value: string) => Amount[]): LeftoverPriceHold[] {
  if (text.length > 50_000 || !cues.test(text)) return [];
  const found = readAmounts(text);
  const stops = [...text.matchAll(/[.!?…]+/gu)].map(match => match.index);
  const holds: LeftoverPriceHold[] = [];
  let stop = 0, lastEnd = 0;
  for (const [at, amount] of found.entries()) {
    const end = amount.index + amount.text.length, previousEnd = lastEnd;
    lastEnd = end;
    while (stop < stops.length && stops[stop]! < amount.index) stop += 1;
    if (amount.pence === null) continue;
    const sentenceStart = Math.max(stop ? stops[stop - 1]! + 1 : 0, amount.index - 200);
    const before = text.slice(sentenceStart, amount.index);
    const clause = before.slice(before.lastIndexOf(",") + 1);
    const next = found[at + 1];
    // Only the words up to the next amount belong to this one.
    const after = text.slice(end, Math.min(next ? next.index : text.length, end + 160));
    let kind: Kind | undefined;
    if (paidByBefore.test(clause.slice(-120))) kind = "paidBy";
    else if (otherAfter.test(after)) kind = "other";
    else {
      // "cancel that" within the next two sentences, with no other amount said between.
      // Only filler may sit between ("… actually scrap that"), or a question someone else asked ("Oh, you're not doing
      // the garage now? Okay cancel that"). Named work between ("Newel post, cancel that") is what was cancelled.
      const cancel = cancelledCue.exec(after.slice(0, 120));
      if (cancel && onlyFiller(after.slice(0, cancel.index))) kind = "cancelled";
      // A later amount said "for the pair of jobs" within the next three sentences replaces this one.
      else {
        // A joint price said "for the pair of jobs" later, within 250 characters and three sentences, replaces this one.
        // The held amount's own words ("£150 pounds for both jobs") are the joint price, so a match right after it never counts.
        const ahead = text.slice(end, end + 250);
        const joint = combinedFor.exec(ahead);
        if (joint && joint.index > 12 && (ahead.slice(0, joint.index).match(/[.!?…]+/gu)?.length ?? 0) <= 3) kind = "combined";
      }
    }
    if (!kind) continue;
    holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence,
      // Only the held amount's own clause is quoted, never another amount (see XM-9).
      question: fitQuestion(text.slice(Math.max(sentenceStart + before.length - clause.length, previousEnd), end).replace(/^[\s,;:]+/u, "").trim(), `”. ${amount.text.trim().slice(0, 80)} ${reason[kind]}. Confirm the price before quoting.`) });
  }
  return holds;
}

/** Opens each line whose price is a held amount (holds are in text order); asks each hold's question once. */
export function applyLeftoverPriceHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly LeftoverPriceHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<LeftoverPriceHold>();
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
