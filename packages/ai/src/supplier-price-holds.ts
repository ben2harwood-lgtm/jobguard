// XM-6 (8 Dec 2026 cross-model stress test): a supplier's price or a material the builder isn't charging for is never
// saved as the price of the work. Both readers hold such an amount open and ask; no figure is ever worked out.
//   "Wickes want sixty quid for the tap but I'll do you the supply and fit for ninety five"
//   "Bonding bags are eleven pounds at the merchant, not charging you for those separately"
//   "Screwfix faceplates are three quid, that's their price not mine"
type Amount = { text: string; index: number; pence: number | null };
export type SupplierPriceHold = { priceStart: number; priceEnd: number; pence: number; question: string };

const supplier = "(?:screwfix|wickes|b\\s?&\\s?q|b\\s+and\\s+q|howdens|magnet|currys|argos|ikea|toolstation|travis\\s+perkins|jewsons?|plumb\\s+cent(?:er|re)|city\\s+plumbing|topps\\s+tiles|wren|selco|homebase|the\\s+(?:merchants?|suppliers?|builders['’]?\\s+merchants?)|(?:the\\s+)?trade\\s+(?:counter|price))";
// A supplier said as the one with the price: "Wickes want", "B&Q is", "Howdens quoted me", "Argos price was",
// or a supplier's item priced straight after it: "Screwfix caulk is £8", "the IKEA ones at £9", "Screwfix toilet's £120"
// (with no other amount in between: "Screwfix toilet's £120 and fit it for eighty pounds" keeps the £80). XM-9 desktop
// review P2-5: only price words between ("Replace the Screwfix tap's cartridge for £60" is the builder's own price).
const supplierPrice = new RegExp(`\\b${supplier}(?:['’]s)?\\s+(?:(?:price|prices|cost)\\s+)?(?:has|have|had|want|wants|wanted|sell|sells|charge|charges|quoted?(?:\\s+me)?|do|does|did|is|are|was|were|list|lists|price)\\b[^.!?;\\n]{0,80}$|\\b${supplier}\\s+(?:[\\p{L}-]+\\s+){1,2}?(?:is|are|was|were|costs?|at)\\s+[^.!?;,\\n]{0,30}$|\\b${supplier}\\s+(?:[\\p{L}-]+\\s+)?[\\p{L}-]+['’]s\\s+(?:(?:price|cost|about|around|roughly|only|just)\\s+)?$`, "iu");
// After the amount: "at the merchant", "from Screwfix", "that's their price not mine", "for the part" with the builder's own price after it.
const supplierAfter = new RegExp(`^\\s*(?:pounds?|quid)?\\s*(?:(?:at|from|in)\\s+${supplier}\\b|[^.!?\\n]{0,40}(?<!\\bnot\\s+)\\btheir\\s+price\\b)`, "iu");
// Not charged: "not charging you for those", "I won't charge for it", "she's buying those herself", "customer's buying".
const notCharged = /\b(?:not\s+charg(?:ing|ed)|won['’]?t\s+(?:be\s+)?charg(?:e|ing)|(?:i['’]?m\s+)?not\s+(?:going\s+to\s+)?charge|no\s+charge\s+for\s+(?:it|them|those|that)|(?:she|he|they|you|customer)['’]?(?:s|re|\s+is|\s+are)?\s+(?:buying|supplying|getting)\s+(?:it|them|those|that|these)?\s*(?:her|him|them|your)sel(?:f|ves)|(?:she|he|they|you|customer)['’]?(?:s|re|\s+is|\s+are)\s+buying\s+(?:it|them|those|that|these)\b|what\s+(?:she|he|they)['’]?(?:s|re|\s+is|\s+are)\s+buying)/iu;

// #1398 desktop review P2-4: "I won't charge for delivery" waives something else, so the amount before it stays the price.
// #1398 desktop round 2 P1-1: unless the thing named is the priced item itself ("Caulk is £8 but I won't charge for the
// caulk"); P2-5: "I won't charge you for delivery" names delivery too.
// #1398 desktop round 5 (conservative, after four rounds of new phrasings): a waiver names something else only when it
// names a known separate charge ("delivery", "the call-out", "travel", "VAT" …). Any other words ("the tube of caulk",
// "a tube of it") are taken as the priced item, so the price is held and asked about.
// #1398 desktop round 7 P1-1 (conservative): work words ("fitting it", "supplying the caulk", "labour", "-ing") are never
// another charge, since they can name the priced work itself; the price is held and asked about.
const otherCharge = /^\s+(?:(?:you|them|her|him|the\s+customer)\s+)?for\s+(?:(?:the|a|an|any|my|your|their)\s+)?(?:deliver(?:y|ies|ing)|call[\s-]?outs?|travel(?:l?ing)?|parking|congestion|mileage|petrol|fuel|disposal|skips?|tip(?:ping)?|removal|waste|vat|visits?|surveys?|quotes?|first\s+hour)\b/iu;
// #1398 desktop round 6 P1-1 (conservative): a waiver that names a word of the priced item's own clause ("Skirting is £80 but
// I won't charge you for the skirting", "skip hire … for the skip hire") names the item, never something else.
const fillerWord = /^(?:the|and|for|are|was|but|its|that|this|those|these|which|with|our|your|their|his|her|you|them|him|customer|any|charge|charging|cost|costs|is)$/u;
const namesOther = (rest: string, match: RegExpExecArray, item = "") => {
  const after = rest.slice(match.index + match[0].length);
  const waived = otherCharge.exec(after);
  // #1398 desktop round 9 P1-2: the waiver must name only that other charge ("for delivery or fitting" also waives fitting).
  if (!waived || !/^\s*(?:$|[.,;!?]|(?:on\s+(?:this|that)|this\s+time|though|mate|either)\b)/iu.test(after.slice(waived.index + waived[0].length))) return false;
  const itemWords = new Set((item.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter(word => !fillerWord.test(word)));
  // #1398 desktop round 8 P1-2: one word stem is enough ("remove" / "removal").
  return !(waived[0].toLowerCase().match(/\p{L}{3,}/gu) ?? []).some(word => itemWords.has(word)
    || word.length >= 4 && [...itemWords].some(other => other.length >= 4 && other.slice(0, 4) === word.slice(0, 4)));
};
// After the amount, the "not charged" words must belong to it: "£9 are what she's buying herself" does, but in run-on
// speech "£1,200 the laminate theyre getting themselves" names a new thing first, so the £1,200 is still the work's price.
const notChargedNext = (rest: string, item = "") => {
  const match = notCharged.exec(rest);
  return !!match && match.index <= 20 && !namesOther(rest, match, item) && !/\b(?:the|a|an|this|that|those|these|his|her|their|my|your)\b/iu.test(rest.slice(0, match.index));
};
// #1354 desktop review P1: "Caulk is £8, I won't charge for it" refers back across the comma. Only filler may sit between
// ("£350 labour, they're buying it themselves" names the labour, so that £350 stays the work's price).
const notChargedAfterComma = (rest: string, item = "") => {
  const match = notCharged.exec(rest.slice(0, 80));
  return !!match && !namesOther(rest, match, item) && /^[\s,;:-]*(?:(?:pounds?|quid|and|but|so|though|mind|mind\s+you|oh|mate|i|i['’]?m|i\s+am|we['’]?re|we\s+are|we)[\s,;:-]+)*$/iu.test(rest.slice(0, match.index));
};
// #1354 desktop review P2: "Fitting the Screwfix tap is £60" prices the fitting, not the supplier's tap.
// #1398 desktop review P1-1: only when the amount prices the fitting; "Fit the Screwfix tap which costs £60" still says what
// the supplier's tap costs.
// #1398 desktop round 2 P1-2: the builder's own cost too ("at a cost to me of £60", "costing me £60"); such an item cost
// is a supplier's price in its own right.
// #1398 desktop round 7 P1-3 (conservative): any cost word after the supplier ("at a trade cost to me of £60") is the
// item's cost.
// #1398 desktop round 8 P1-1: a trade price, or a price "to me", too.
const itemCost = /\bcost(?:s|ing)?\b|\bpa(?:y|id)\b|\btrade\b|\bto\s+(?:me|us)\b|\b(?:which|that|it)(?:['’]s|\s+(?:costs?|is|are|was|were|comes?\s+(?:in\s+)?at|sells?\s+(?:for|at)))\b|\b(?:costing|priced\s+at|going\s+for|retails?)\b|\bat\s+a\s+cost\b|\bcost(?:s|ing)?\s+(?:me|us)\b/iu;
// #1398 desktop round 6 P1-2: the next job needs its own object ("…, fit the basin"); ", supply cost to me" is no job.
const restPlain = /^\s*(?:pounds?|quid)?(?:[\s,]*(?:labour|fitted|to\s+fit|for\s+fitting|fitting|only|all\s+in|inc(?:l|luding)?\.?\s+vat|plus\s+vat|\+\s*vat|(?:the\s+)?lot))*\s*(?:$|[.!?\n]|[,;]\s*(?:(?:and|then|also)\s+)?(?:fit|fitting|lay|hang|install|paint|supply|tile|plaster|fix|replace|put|build|strip|remove)\s+(?:the|a|an|some|new|two|three|four|five|it|them|up|in|out|\d)\b|\s+and\s+(?:fit|lay|hang|install|paint|supply|tile|plaster|fix|replace|put|build|strip|remove)\s+(?:the|a|an|some|new|two|three|four|five|it|them|up|in|out|\d)\b)/iu;
const fittingLead = /\b(?:fit|fitting|install|installing|plumb(?:ing)?\s+in|hang|hanging|lay|laying|labour\s+(?:for|on))\s+(?:the\s+|a\s+|an\s+|your\s+|their\s+|her\s+|his\s+)?$/iu;

// The builder's cost needs no named supplier. Keep the following fitting price separate.
const costBefore = /\bcost(?:s|ing)?\s+(?:me|us)\s*,?\s*$/iu;
const costAfter = /^\s*(?:pounds?|quid)?\s*,?\s*(?:(?:(?:that['’]?s|that\s+is|which\s+is)\s+)?what\s+(?:it|they)\s+costs?\s+(?:me|us)|(?:(?:it|they)\s+)?costs?\s+(?:me|us)\s+that)\b/iu;
// In run-on speech "those" can close the previous waiver before an explicit new fitting price.
const nextFitting = /^\s*(?:pounds?|quid)?\s*(?:not\s+charging\s+(?:you\s+)?for|customer(?:['’]?s|\s+is)\s+supplying)\s+(?:it|that|those|them)\s+(?:and\s+)?(?:fit|install)\s+(?:the|a|an)\s+[\p{L}-]+\s+for\s*$/iu;
const customerSupplies = /\bcustomer(?:['’]?s|\s+is)\s+supplying\b/iu;
const unchargedMaterial = (lead: string, rest: string) => {
  // Look across the comma only when it leads straight into the amount, not a new job.
  const item = lead.replace(/,\s*$/u, "").split(/[,;]/u).at(-1)!;
  if (customerSupplies.test(item) || /\bnot\s+charging\b/iu.test(item)) return true;
  // "Taps £50, customer's supplying them" describes the material, unlike "Fit the taps for £60".
  const after = rest.replace(/^\s*(?:pounds?|quid)?\s*,?\s*(?:(?:but|and)\s+)?(?:the\s+)?/iu, "");
  const fittingPrice = /\b(?:fit|fitting|install|installing|labour)\b[^,;]{0,60}\b(?:for|at)\s*$/iu.test(item);
  return customerSupplies.exec(after)?.index === 0 && !fittingPrice;
};

// A question never passes the 500-character cap; the quoted words are trimmed to fit (never on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Supplier prices and uncharged material said beside the builder's own price. */
export function supplierPriceHolds(text: string, readAmounts: (value: string) => Amount[]): SupplierPriceHold[] {
  // #1354 desktop review P1: "that's their price not mine" with no supplier named is a cue too.
  if (text.length > 50_000 || !new RegExp(`\\b${supplier}\\b|\\bcharg|\\bcost|\\bbuying\\b|\\bsupplying\\b|\\bgetting\\b|\\btheir\\s+price\\b`, "iu").test(text)) return [];
  const found = readAmounts(text).filter((amount): amount is Amount & { pence: number } => amount.pence !== null);
  // #1354 desktop review P2: a new line ends the clause too, so a supplier said on one line never reaches the next.
  // #1398 desktop review P1-2: a decimal point is not a stop ("Caulk is £8.50, I won't charge for it").
  const stops = [...text.matchAll(/[!?\n]|\.(?!\d)|(?<!\d)\./gu)].map(match => match.index);
  const holds: SupplierPriceHold[] = [];
  let stop = 0;
  found.forEach((amount, index) => {
    const end = amount.index + amount.text.length;
    while (stop < stops.length && stops[stop]! < amount.index) stop += 1;
    const sentenceStart = Math.max(stop ? stops[stop - 1]! + 1 : 0, amount.index - 200);
    const sentenceEnd = Math.min(stops[stop] ?? text.length, end + 200);
    // The clause the amount is said in: back to the last comma or "but"; "not charged" words only count up to the next comma
    // ("£350 labour, they're buying it themselves" is the labour price, not the material).
    const before = text.slice(sentenceStart, amount.index);
    const clauseStart = Math.max(before.lastIndexOf(","), before.search(/\bbut\b(?!.*\bbut\b)/iu)) + 1;
    const clause = before.slice(clauseStart);
    const rest = text.slice(end, Math.min(sentenceEnd, found[index + 1]?.index ?? text.length));
    const said = text.slice(sentenceStart, sentenceEnd).trim();
    const money = amount.text.trim().slice(0, 80);
    const supplierAt = clause.search(new RegExp(`\\b${supplier}\\b`, "iu"));
    // #1398 desktop round 3 P1-2: the builder's cost said straight after the amount ("at £60, that's what it costs me"), or
    // a second supplier said for the fitted item ("the Wickes tap that the supplier quoted me £60"), is the item's cost too.
    const afterSupplier = supplierAt >= 0 ? clause.slice(supplierAt).replace(new RegExp(`^${supplier}`, "iu"), "") : "";
    // #1398 desktop round 4 P1-1: "that's what Wickes charge me" after the amount names the supplier's charge too.
    const restSentence = text.slice(end, sentenceEnd);
    const itemCosted = supplierAt >= 0 && (itemCost.test(clause.slice(supplierAt))
      || new RegExp(`\\b${supplier}\\b`, "iu").test(afterSupplier) && supplierPrice.test(afterSupplier));
    // #1398 desktop round 5 (conservative): fitting a supplier's item keeps its price only when nothing but fitting words, or
    // the next job, follows the amount in its sentence ("Fit the Wickes tap for £90, fit the basin …"). Anything else
    // ("that's the cost to me", "that's what I pay for it") holds the price and asks.
    // #1398 desktop round 9 P1-1: the next sentence may say whose price it was ("That's their price, not mine").
    const nextSentence = text.slice(sentenceEnd + 1, Math.min(stops[stop + 1] ?? text.length, sentenceEnd + 80));
    const fitting = supplierAt >= 0 && fittingLead.test(clause.slice(0, supplierAt)) && !itemCosted && restPlain.test(restSentence)
      && !/\b(?:their|supplier['’]?s?|not\s+mine|cost|costs|paid|pay|trade)\b/iu.test(nextSentence.split(/£|\d/u)[0]!);
    // #1398 desktop review P2-3: the words after the amount end at the sentence (or line) and the next amount.
    const previous = found[index - 1];
    const previousEnd = previous ? previous.index + previous.text.length : 0;
    const lead = text.slice(Math.max(sentenceStart, previousEnd), amount.index);
    const startsNewWork = previousEnd > sentenceStart && nextFitting.test(lead);
    if (!fitting && (supplierPrice.test(clause) || itemCosted) || supplierAfter.test(rest.slice(0, 80))
      || costBefore.test(lead) || costAfter.test(rest)) {
      holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence,
        question: fitQuestion(said, `”. ${money} sounds like a supplier's price, not your price for the work. Confirm the price before quoting.`) });
    } else if (!startsNewWork && (unchargedMaterial(lead, rest) || notCharged.test(clause.slice(-60)))
      || notChargedNext(rest.split(/[,;]/u)[0]!.slice(0, 80), before) || notChargedAfterComma(rest, before)
      // #1398 desktop round 6 P1-3: a line that is only the waiver ("Caulk is £8\nI won't charge for it") refers back to the
      // amount that ends the line before.
      || text[sentenceEnd] === "\n" && !rest.trim() && notChargedAfterComma(text.slice(sentenceEnd + 1, stops[stop + 1] ?? text.length), before)) {
      holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence,
        question: fitQuestion(said, `”. ${money} sounds like material you aren't charging for or the customer is buying. Confirm whether it belongs in the quote.`) });
    }
  });
  return holds;
}

/** Opens each line whose price is a held amount (holds are in text order); asks each hold's question once. */
export function applySupplierPriceHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly SupplierPriceHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<SupplierPriceHold>();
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
