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
// #1399 desktop round 6: a range said with its unit ("four or five hours") is a count, not an option.
// #1399 desktop round 7 P1-1: only with a bare number straight before the "or" too ("one coat for £100; or two coats" offers).
const offeringOr = "(?<!\\bgive\\s)\\bor\\b(?!(?<=(?:\\d|\\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety))\\s+or)\\s+(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\s+(?:hours?|hrs?|days?|weeks?|coats?|men|lads|people|times|metres?|meters?|feet|foot|inch(?:es)?|mm|cm)\\b)(?!\\s+(?:so|thereabouts|more|less|under|over|near\\s+enough|rather|should\\s+i\\s+say|make\\s+that|i\\s+mean|even|anything|something|was\\s+it|is\\s+it|take)\\b)";
// The "or" must belong to this price: no other number comes between them ("£260, the hall either full skim at £190 or
// just patch at £75" leaves the £260 alone).
// #1399 desktop round 6 P1-4 (conservative): only a number said as money ("£…", "at/for/is …", "… pounds/quid/grand")
// between the price and the "or" breaks the option; any other number ("sixteen-and-a-half-inch", "a pack of 16") is a size.
const moneyNumber = "(?:\\d[\\d,.]*|\\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\\b)";
// #1399 desktop round 7 P1-2: "for sixteen rings" is a quantity, so a number word with its noun after it never counts.
const nounAfter = "(?=[\\s-]+(?!(?:pounds?|quid|grand|k|hundred|thousand|and|or|each|per|a|an|the|with|for|to|on|in|at|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\b)\\p{L})";
// #1399 desktop round 8 P1-4: a fractional size ("sixteen-and-a-half-inch") is a quantity too.
// #1399 desktop round 9 P1-1: a range ("sixteen to eighteen handles") is a quantity too.
const quantity = `(?:${nounAfter}|[\\s-]+and[\\s-]+a[\\s-]+(?:half|quarter)\\b|[\\s-]+(?:to|or)[\\s-]+${moneyNumber}${nounAfter})`;
const plainUntilOr = `(?:(?!\\bor\\b|£|\\b(?:at|for|is|costs?)\\s+(?!${moneyNumber}${quantity})${moneyNumber}|${moneyNumber}[\\s-]*(?:pounds?|quid|grand|k)\\b)[^.!?]){0,100}?`;
const optionGap = new RegExp(`^${plainUntilOr}(?:${offeringOr}|\\b(?:might|may|could)\\s+(?:go\\s+for|want|have|pick|choose|prefer)\\b|\\b(?:cheaper|dearer|pricier)\\s+(?:one|option)\\b)[^.!?]*$`, "iu");
const optionAfter = new RegExp(`^${plainUntilOr}(?:${offeringOr}|\\b(?:cheaper|dearer|pricier)\\s+(?:one|option)\\b)[^.!?]{0,60}?${numberish}`, "iu");
const optionBefore = new RegExp(`(?:£|\\b(?:at|for|is)\\s+)${numberish}[^.!?]{0,80}?${offeringOr}${plainUntilOr.replace("\\bor\\b|", "")}$`, "iu");

// A sentence that names the options and leaves the choice open: "Either gas hob or induction, they'll pick."
const choiceOpen = /\beither\b[^.!?]{1,120}?\bor\b[^.!?]{0,160}?\b(?:(?:they|she|he|you|customer)['’]?(?:ll|s|re|\s+will|\s+is|\s+are|\s+has|\s+have)?\s+(?:pick|choose|decide|say|tell|let\s+me\s+know|ring|picking|choosing|deciding)|haven['’]?t\s+(?:said|decided|chosen)|(?:their|her|his|your)\s+(?:call|choice)|up\s+to\s+(?:them|her|him|you))/iu;

// The option words of "either X or Y": the content words of X and of Y, never filler ("the", "they'll", "pick").
const notOptionWord = /^(?:the|and|one|new|with|for|they|she|his|her|you|customer|pick|choose|decide|say|tell|let|know|ring|picking|choosing|deciding|haven|said|decided|chosen|their|call|choice|them|him|will|ll|either|just|full|fit|fitted|fitting|supply|install|installed|going|might|want|wants)$/u;
const grammarWord = /^(?:the|and|with|for|they|she|his|her|you|them|him|will|either|just)$/u;
// #1399 desktop round 5 (conservative, after four rounds of new phrasings): a price is held when its work clause says ANY
// word of either option. Words match across endings ("doors"/"door", "switches"/"switch"); a short trade name ("TV") is a
// word in any case. This can hold an unrelated price that shares a word ("Fit the gas boiler" after "gas hob or induction
// hob"); that row is asked about, never kept wrong.
const shortStop = /^(?:an|as|at|be|by|do|go|he|if|in|is|it|me|my|no|of|on|or|so|to|up|us|we)$/u;
const optionWords = (said: string) => (said.toLowerCase().match(/\p{L}{2,}/gu) ?? []).filter(word => word.length > 2 || !shortStop.test(word));
// #1399 desktop round 6 P2-5: only a real ending ("doors", "fitted", "switches"), never "study" for "stud".
const endings = ["s", "es", "ed", "d", "ing", "er", "ers"];
// #1399 desktop round 7 P1-3: a dropped "e" or doubled last letter too ("tile"/"tiling", "skim"/"skimming").
const stem = (word: string) => word.replace(/(?:ing|ers|er|ed|es|s)$/u, "").replace(/e$/u, "").replace(/(\p{L})\1$/u, "$1");
const sameWord = (a: string, b: string) => a === b || endings.some(ending => a + ending === b || b + ending === a)
  || a.length > 3 && b.length > 3 && stem(a).length >= 3 && stem(a) === stem(b) && (a.endsWith("ing") || b.endsWith("ing") || a.endsWith("ed") || b.endsWith("ed"));
// The option words of "either X or Y": each side's content words, cut at a place said after it ("pine in the hall").
function optionSides(choice: string): string[] {
  const options = /\beither\b([^.!?]{1,120}?)\bor\b([^.!?,;]{0,80})/iu.exec(choice);
  if (!options) return [];
  return [options[1]!, options[2]!.replace(/\b(?:they|she|he|you|customer)\b(?!-)[\s\S]*$/iu, "")].flatMap(side => {
    // #1399 desktop round 6 P1-1 (conservative): every word of each side counts, the place or material after it too
    // ("a worktop in granite"); a later price that shares only the place ("paint the hall") is asked about, never kept wrong.
    const all = optionWords(side);
    const content = all.filter(word => !notOptionWord.test(word));
    return content.length ? content : all.filter(word => !grammarWord.test(word)).slice(0, 1);
  });
}
// #1399 desktop round 9 P1-2: any ordinal ("the second hob", "the other one") points at an option.
const byPlace = /\b(?:first|second|third|other|last|former|latter|option\s+(?:one|two|three|[123ab]))\b/iu;
const namesOption = (said: string, words: string[]) => optionWords(said).some(word => words.some(option => sameWord(word, option)));
// #1399 desktop review P1-2: a number said for a size or a rating ("thirteen amp induction") is not a price in the
// choice's own sentence; a money-like number is (£, "at", "for", "is", or pounds after it).
const numberWords = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred";
// #1399 desktop round 5 (conservative): only an amount said as money (£, or "… pounds/quid/grand") prices the choice in its
// own sentence; a bare number there (a size, a count) never stops the later prices being held.
// #1399 desktop round 7: "either stone at two hundred and fifty or wood at …" prices the options in their own sentence too.
// #1399 desktop round 8 P1-1: "for sixteen handles" is a quantity (a number with its noun), never the options' price.
const pricedInChoice = new RegExp(`£\\s?\\d|\\b(?:at|for)\\s+(?!${moneyNumber}${quantity})(?:\\d|\\b(?:${numberWords})\\b)(?![\\w\\s-]{0,30}?\\b(?:inch|inches|mm|cm|metres?|meters?|amps?|rings|brackets|coats?)\\b)|(?:\\d|\\b(?:${numberWords})\\b)[\\s\\w-]{0,30}?\\b(?:pounds?|quid|grand)\\b`, "iu");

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
    // #1399 desktop round 8 P1-3: options with no word ("13A or 32A") still hold the first two prices.
    // Only the amounts in the next 400 characters and three sentences (found by binary search, so many choices stay fast).
    let index = 0, high = found.length;
    while (index < high) { const middle = (index + high) >> 1; if (found[middle]!.index <= start) index = middle + 1; else high = middle; }
    // #1399 desktop round 7 (conservative): the first two prices after an open choice are the options' own, however they are
    // named ("the first hob", "customer-supplied pine", "Tile the walls"), so they are always held; later ones when they
    // name an option.
    const first = index;
    for (; index < found.length; index += 1) {
      const amount = found[index]!, at = sentenceOf(amount.index);
      if (at > sentence + 3 || amount.index - start > 400) break;
      if (index - first < 2) { hold(index); continue; }
      // #1399 desktop review P1-4: the amount's own work clause, both sides of it ("Fit the door for £110 in oak"), up to
      // a comma, a semicolon, its sentence or the next or previous amount, never into the next item ("fit a lock for £40").
      const previous = found[index - 1], following = found[index + 1];
      const end = amount.index + amount.text.length;
      const sentenceFrom = Math.max(at ? stops[at - 1]! + 1 : 0, previous && previous.index > start ? previous.index + previous.text.length : 0);
      const sentenceTo = Math.min(stops[at] ?? text.length, following ? following.index : text.length);
      // #1399 desktop round 5 (conservative): the whole lead back to the sentence or the previous amount ("Fit the oak door,
      // it comes in at £110"), and the tail up to the next work ("£40 and fit the pine door").
      // A last clause that starts new work ("…in oak, fit a lock for £40") is the price's own lead.
      // #1399 desktop round 6 P1-2 and P1-3 (conservative): the whole lead counts ("For oak, fit the door for £110"), and a
      // price said for an option by its place in the list ("the first option", "option two", "the second one") is held.
      const lead = text.slice(sentenceFrom, amount.index);
      const tail = text.slice(end, sentenceTo);
      const to = tail.search(/[,;]|\b(?:and|then|plus|also)\b/iu);
      const said = `${lead} ${to < 0 ? tail : tail.slice(0, to)}`;
      if (namesOption(said, sides) || byPlace.test(said)) hold(index);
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
