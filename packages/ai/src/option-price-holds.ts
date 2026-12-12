// XM-4 (8 Dec 2026 cross-model stress test): prices for options the customer hasn't chosen between are never saved
// as fixed prices. Both readers hold every option's price open and ask; no figure is ever picked or worked out.
//   "either the laminate at three hundred pounds or the quartz template and fit at eight hundred and fifty pounds"
//   "Curtain pole, thirty pounds or forty with the bracket kit, she'll choose"
//   "Towel rail three hundred and twenty pounds, but they might go for the cheaper one at two seventy"
//   "Either gas hob or induction, they'll pick. Gas hob install £110, induction needs a new cable so £175 all in."
type Amount = { text: string; index: number; pence: number | null };
export type OptionPriceHold = { priceStart: number; priceEnd: number; pence: number; question: string };

// Between two prices in one sentence: an "or" that offers another option (not "or so", "or rather", "or more" …), or
// "might go for" another one.
// The other option is often a bare number ("thirty pounds or forty with the bracket kit", "or one ninety weekend",
// "the cheaper one at two seventy"), which isn't read as an amount: an offering "or" with a number after it, or a
// money-like number ("at …", "for …", "£…") then "or" before this price, still makes it an option.
const numberish = "(?:£\\s?\\d|\\d|\\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\\b)";
const offeringOr = "(?<!\\bgive\\s)\\bor\\b(?!\\s+(?:so|thereabouts|more|less|under|over|near\\s+enough|rather|should\\s+i\\s+say|make\\s+that|i\\s+mean|even|anything|something|was\\s+it|is\\s+it|take)\\b)";
// The "or" must belong to this price: no other number comes between them ("£260, the hall either full skim at £190 or
// just patch at £75" leaves the £260 alone).
// #1399 desktop round 2 P1-3: a quantity said with its noun ("with sixteen rings", "16 rings") is not a price between them.
// #1399 desktop round 4 P1-5: a hyphenated size ("sixteen-inch brackets") is a quantity too.
const quantityNoun = "(?![\\s-]+(?:pounds?|quid|grand|hundred|thousand|and|or|each|a|per|for|at|p|k|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\b)[\\s-]+\\p{L}";
const plainUntilOr = `(?:(?!\\bor\\b|£|\\d(?![\\d,.]*${quantityNoun})|\\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\\b(?!${quantityNoun}))[^.!?]){0,100}?`;
const optionGap = new RegExp(`^${plainUntilOr}(?:${offeringOr}|\\b(?:might|may|could)\\s+(?:go\\s+for|want|have|pick|choose|prefer)\\b|\\b(?:cheaper|dearer|pricier)\\s+(?:one|option)\\b)[^.!?]*$`, "iu");
const optionAfter = new RegExp(`^${plainUntilOr}(?:${offeringOr}|\\b(?:cheaper|dearer|pricier)\\s+(?:one|option)\\b)[^.!?]{0,60}?${numberish}`, "iu");
const optionBefore = new RegExp(`(?:£|\\b(?:at|for|is)\\s+)${numberish}[^.!?]{0,80}?${offeringOr}${plainUntilOr.replace("\\bor\\b|", "")}$`, "iu");

// A sentence that names the options and leaves the choice open: "Either gas hob or induction, they'll pick."
const choiceOpen = /\beither\b[^.!?]{1,120}?\bor\b[^.!?]{0,160}?\b(?:(?:they|she|he|you|customer)['’]?(?:ll|s|re|\s+will|\s+is|\s+are|\s+has|\s+have)?\s+(?:pick|choose|decide|say|tell|let\s+me\s+know|ring|picking|choosing|deciding)|haven['’]?t\s+(?:said|decided|chosen)|(?:their|her|his|your)\s+(?:call|choice)|up\s+to\s+(?:them|her|him|you))/iu;

// The option words of "either X or Y": the content words of X and of Y, never filler ("the", "they'll", "pick").
const notOptionWord = /^(?:the|and|one|new|with|for|they|she|his|her|you|customer|pick|choose|decide|say|tell|let|know|ring|picking|choosing|deciding|haven|said|decided|chosen|their|call|choice|them|him|will|ll|either|just|full|fit|fitted|fitting|supply|install|installed|going|might|want|wants)$/u;
const grammarWord = /^(?:the|and|with|for|they|she|his|her|you|them|him|will|either|just)$/u;
// #1399 desktop round 4 P1-2 and P1-4: words are compared singular ("oak doors" names "the oak door"), and a short name
// said in capitals ("TV", "PC") is a word too.
const singular = (word: string) => word.length > 3 && /[^s]s$/u.test(word) ? word.slice(0, -1) : word;
const optionWords = (said: string) => (said.match(/\p{L}{3,}|\b\p{Lu}{2}\b/gu) ?? []).map(word => singular(word.toLowerCase()));
type OptionSide = { distinct: string[]; shared: string[]; excludes?: string[] };
// #1399 desktop review P1-3 and P2-5: each option keeps its own words. A side that is only a filler word ("new or
// reclaimed") keeps that word; a word both options share ("gas hob or induction hob") only counts with a word that tells
// them apart, so "Fit the gas boiler" is not the gas hob's price.
function optionSides(choice: string): OptionSide[] {
  const options = /\beither\b([^.!?]{1,120}?)\bor\b([^.!?,;]{0,80})/iu.exec(choice);
  if (!options) return [];
  const words = (side: string) => {
    const all = optionWords(side);
    const content = all.filter(word => !notOptionWord.test(word));
    return { content: new Set(content.length ? content : all.filter(word => !grammarWord.test(word)).slice(0, 1)),
      modifiers: all.filter(word => !grammarWord.test(word)) };
  };
  // The second side ends at its own filler ("induction, they'll pick" is cut at the comma already).
  const [first, second] = [words(options[1]!), words(options[2]!.replace(/\b(?:they|she|he|you|customer)\b[\s\S]*$/iu, ""))];
  const shared = [...first.content].filter(word => second.content.has(word));
  // #1399 desktop round 2 P1-1: "a new door or a reclaimed door": when shared words leave a side with nothing, the filler
  // word that tells it apart ("new") is that side's word.
  return [first, second].map((side, at) => {
    const other = at ? first : second;
    const distinct = [...side.content].filter(word => !shared.includes(word));
    const told = distinct.length ? distinct : side.modifiers.filter(word => !shared.includes(word) && !other.modifiers.includes(word)).slice(0, 1);
    // #1399 desktop round 3 P1-3: "laminate or laminate with underlay": an option wholly inside the other is named by its
    // own words, said without the other option's extra words.
    const extra = [...other.content].filter(word => !side.content.has(word));
    if (!told.length && side.content.size && extra.length) return { distinct: [...side.content], shared: [], excludes: extra };
    return { distinct: told, shared };
  }).filter(side => side.distinct.length);
}
// #1399 desktop round 2 P2-6: a side of more than one word ("gas hob") is named by its last word, or by a word said with no
// other thing after it ("the oak for £110"); "Fit the gas boiler" names a boiler, not the gas hob.
// #1399 desktop round 3 P1-2: a telling word said on its own ("lay the oak for £110") names "oak flooring" without the
// shared word too.
const namesOption = (clause: Set<string>, said: string, sides: OptionSide[]) => sides.some(side => {
  const alone = side.distinct.some(word =>
    new RegExp(`\\b${word}s?\\b(?!\\s+(?!(?:for|at|is|are|was|that['’]?s|it['’]?s|costs?|comes|in|on|and|so|then|£|pounds?|quid)\\b)\\p{L})`, "iu").test(said));
  return (side.distinct.length < 2 || clause.has(side.distinct.at(-1)!) || alone)
    && side.distinct.some(word => clause.has(word)) && (!side.shared.length || side.shared.some(word => clause.has(word)) || alone)
    && !(side.excludes ?? []).some(word => clause.has(word));
});
// #1399 desktop review P1-2: a number said for a size or a rating ("thirteen amp induction") is not a price in the
// choice's own sentence; a money-like number is (£, "at", "for", "is", or pounds after it).
const numberWords = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred";
const pricedInChoice = new RegExp(`£\\s?\\d|\\b(?:at|for|is|costs?|about|around|or)\\s+(?:\\d|\\b(?:${numberWords})\\b)(?![\\d\\s-]*(?:(?:${numberWords})[\\s-]*)*(?:amps?|a|v|w|mm|mil|cm|met(?:re|er)s?|kw|kilowatts?|watts?|inch(?:es)?|ft|feet|foot|litres?|gang|way|panels?|bar|volts?|years?|days?|weeks?|coats?|(?:(?!(?:with|for|at|and|or|the|an?|on|in|to|plus|each|per|pounds?|quid)\\b)\\p{L}+[\\s-]+){0,2}(?!(?:pounds|bucks|quids)\\b)\\p{L}{2,}s)\\b)|(?:\\d|\\b(?:${numberWords})\\b)[\\s\\w-]{0,30}?\\b(?:pounds?|quid|grand)\\b`, "iu");

// A question never passes the 500-character cap; the quoted words are trimmed to fit (never on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Prices for options not yet chosen between. */
export function optionPriceHolds(text: string, readAmounts: (value: string) => Amount[]): OptionPriceHold[] {
  if (text.length > 50_000 || !/\b(?:or|might|may|could|cheaper|dearer|pricier)\b/iu.test(text)) return [];
  const found = readAmounts(text).filter((amount): amount is Amount & { pence: number } => amount.pence !== null);
  // Sentence stops: a full stop that is not a decimal point, "!", "?" or a new line (a JOB: header is not an ITEM row).
  // #1399 desktop review P1-1: separators with nothing between them ("pick.\nFit") are one stop, not two sentences.
  const stops: number[] = [];
  for (const match of text.matchAll(/(?<!\d)\.|\.(?!\d)|[!?\n]/gu)) {
    const last = stops.at(-1);
    if (last !== undefined && !text.slice(last + 1, match.index).trim()) stops[stops.length - 1] = match.index;
    else stops.push(match.index);
  }
  const sentenceOf = (at: number) => { // index of the sentence an offset is in (stops are few per amount; walked forward)
    let low = 0, high = stops.length;
    while (low < high) { const middle = (low + high) >> 1; if (stops[middle]! < at) low = middle + 1; else high = middle; }
    return low;
  };
  const held = new Set<number>();
  const hold = (index: number) => held.add(index);
  found.forEach((amount, index) => {
    const next = found[index + 1];
    const end = amount.index + amount.text.length;
    const sentence = sentenceOf(amount.index);
    const sentenceStart = Math.max(sentence ? stops[sentence - 1]! + 1 : 0, amount.index - 240);
    const sentenceEnd = Math.min(stops[sentence] ?? text.length, end + 200);
    if (optionAfter.test(text.slice(end, sentenceEnd)) || optionBefore.test(text.slice(sentenceStart, amount.index))) hold(index);
    if (!next) return;
    if (sentenceOf(next.index) !== sentence || next.index - end > 140) return;
    if (optionGap.test(text.slice(end, next.index))) { hold(index); hold(index + 1); }
  });
  // The options named in one sentence ("Either gas hob or induction, they'll pick."), priced in the next few: hold each later
  // price whose own clause names one of the options ("Fit a gas hob for £110." "Fit an induction hob for £175.").
  // #1355 desktop review: prices said in separate sentences or on new lines count; a price that names neither option
  // ("Either black or white, they'll pick. Paint the door for £60, fit a lock for £40.") is not an option's price.
  for (const choice of text.matchAll(new RegExp(choiceOpen.source, "giu"))) {
    const sentence = sentenceOf(choice.index);
    const start = sentence < stops.length ? stops[sentence]! : text.length;
    // Options priced in their own sentence (even as bare numbers) are not the next sentences' prices.
    // #1399 desktop round 3 P1-7: only amounts from the choice on ("Fit a lock for 40; either oak or pine" prices the lock).
    const inChoice = found.some(amount => sentenceOf(amount.index) === sentence && amount.index >= choice.index)
      || pricedInChoice.test(text.slice(choice.index, start));
    if (inChoice) continue;
    const sides = optionSides(choice[0]);
    if (!sides.length) continue;
    // Only the amounts in the next 400 characters and three sentences (found by binary search, so many choices stay fast).
    let index = 0, high = found.length;
    while (index < high) { const middle = (index + high) >> 1; if (found[middle]!.index <= start) index = middle + 1; else high = middle; }
    for (; index < found.length; index += 1) {
      const amount = found[index]!, at = sentenceOf(amount.index);
      if (at > sentence + 3 || amount.index - start > 400) break;
      // #1399 desktop review P1-4: the amount's own work clause, both sides of it ("Fit the door for £110 in oak"), up to
      // a comma, a semicolon, its sentence or the next or previous amount, never into the next item ("fit a lock for £40").
      const previous = found[index - 1], following = found[index + 1];
      const end = amount.index + amount.text.length;
      const sentenceFrom = Math.max(at ? stops[at - 1]! + 1 : 0, previous && previous.index > start ? previous.index + previous.text.length : 0);
      const sentenceTo = Math.min(stops[at] ?? text.length, following ? following.index : text.length);
      const lead = text.slice(sentenceFrom, amount.index);
      // "Fit a gas hob, £110": a price with no words of its own in its clause takes the clause before it.
      let from = lead.search(/[^,;]*$/u);
      // #1399 desktop round 2 P1-2: a clause that only introduces the price ("that's £110") takes the clause before too.
      if (!/\p{L}/u.test(lead.slice(from)) || /^\s*(?:that['’]?s|that\s+is|it['’]?s|it\s+is|which\s+is|(?:that|it|which)(?:['’](?:ll|d|s)|\s+(?:will|would|does|is))?\s+(?:be|cost|costs|costing|comes?\s+to|come\s+in\s+at|sets?\s+(?:you|them|her|him)\s+back)|call\s+it|say|so|for|at|and)\s*$/iu.test(lead.slice(from)))
        from = lead.slice(0, Math.max(0, from - 1)).search(/[^,;]*$/u);
      const tail = text.slice(end, sentenceTo);
      // #1399 desktop round 2 P2-5: the tail also ends where the next work starts ("£40 and fit the pine door").
      const to = tail.search(/[,;]|\b(?:and|then|plus|also)\b/iu);
      const said = `${lead.slice(from)} ${to < 0 ? tail : tail.slice(0, to)}`;
      const clause = new Set(optionWords(said));
      if (namesOption(clause, said, sides)) hold(index);
    }
  }
  return [...held].sort((a, b) => a - b).map(index => {
    const amount = found[index]!, end = amount.index + amount.text.length;
    const sentence = sentenceOf(amount.index);
    const from = Math.max(sentence ? stops[sentence - 1]! + 1 : 0, amount.index - 200);
    const said = text.slice(from, Math.min(stops[sentence] ?? text.length, end + 200)).trim();
    return { priceStart: amount.index, priceEnd: end, pence: amount.pence,
      question: fitQuestion(said, `”. ${amount.text.trim().slice(0, 80)} is one of the options, and none is chosen yet. Confirm which option and its price before quoting.`) };
  });
}

/** Opens each line whose price is a held amount (holds are in text order); asks each hold's question once. */
export function applyOptionPriceHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly OptionPriceHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<OptionPriceHold>();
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
