// XM-1 (8 Dec 2026 cross-model stress test): a price whose basis is not settled is never saved as the line total.
// Both readers hold such a price open and ask: it only opens a row, never works out a figure.
//   - a count said after the price: "Fit the handles, twelve pounds, there's twenty two of them" (each or all?);
//   - a day-rate multiplier: "£180. Weekend rate is double and they've said Saturday";
//   - a call-out with an hourly rate after it: "call-out £90 which includes the first hour, then forty five an hour".
type Amount = { text: string; index: number; pence: number | null };
export type RateBasisHold = { priceStart: number; priceEnd: number; pence: number; question: string };

const word = "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|a\\s+dozen|a\\s+couple(?:\\s+of)?|several|a\\s+few)";
const count = `(?:\\d{1,4}|${word}(?:[\\s-]+${word}){0,2})`;
const hedge = "(?:about|around|roughly|maybe|probably|nearly|near\\s+enough|at\\s+least|over|just\\s+over|under)\\s+";
// After the price: ", there's six of them", "there are about eight", "and there's ten", ", six of them". The count must end its
// clause (or be "of them"), so "there's two of us", "two coats", "ten years warranty" and "three of them in the house already"
// are not a count of the priced items (#1351 pre-review A, P2-1).
const countEnd = "(?:\\s+of\\s+(?:them|em|['’]em))?(?=\\s*(?:[,.;:!?]|$|(?:and|so|but|then|mate|like)\\b))";
const countAfter = new RegExp(`^\\s*(?:pounds?|quid)?\\s*[,;:-]?\\s*(?:(?:and|but|mind)\\s+)?(?:(?:there['’]?s|there\\s+(?:is|are|were|will\\s+be|['’]ll\\s+be)|there['’]re|we['’]ve\\s+got|they['’]ve\\s+got)\\s+(?:${hedge})?${count}${countEnd}|${count}\\s+of\\s+(?:them|em|['’]em)(?=\\s*(?:[,.;:!?]|$|(?:and|so|but|then)\\b)))`, "iu");
// A price for one ("each", "a metre", "per door") is a rate, which the readers already handle.
const perAfter = /^\s*(?:pounds?|quid)?\s*(?:each|apiece|a\s+piece|per\b|an?\s+(?!hour\b)[\p{L}]+\b(?!\s+(?:job|day))|the\s+(?:metre|meter|m|square|door|unit|one|length|roll))/iu;
const multiplierDay = "(?:sunday|saturday|weekend|bank\\s+holiday|evening|night|out[\\s-]+of[\\s-]+hours|overtime)s?";
// "twice" alone is how often ("pop back twice at the weekend"), and "double check", "double glazing" and the like are not a rate.
const multiplierWord = "(?:double(?![\\s-]+(?:check|checking|checked|glaz\\w*|sockets?|beds?|doors?|sided|skin|socket|back|up|coat|coats|time))|triple|treble|time\\s+and\\s+a\\s+half|twice\\s+(?:the|as\\s+much|that)|half\\s+as\\s+much\\s+again|plus\\s+(?:fifty|\\d+)\\s*(?:per\\s*cent|%))";
const multiplier = new RegExp(`\\b${multiplierWord}\\b[^.!?]{0,60}?\\b${multiplierDay}\\b|\\b${multiplierDay}\\s+(?:rate|price|work)\\b[^.!?]{0,40}?\\b${multiplierWord}\\b`, "iu");
// "Sunday rate is double but we're doing it Tuesday", "I'm doing it midweek", "if they want Saturday the weekend rate is double":
// the day is settled on an ordinary rate, or the higher rate is only a condition, so the said price stands.
const ordinaryDay = /\b(?:doing|booked|booking|coming|starting|do)\s+(?:it\s+|in\s+)?(?:on\s+(?:a\s+|the\s+)?)?(?:monday|tuesday|wednesday|thursday|friday|weekday|midweek)s?\b|\bon\s+the\s+(?:monday|tuesday|wednesday|thursday|friday)\b|\bmidweek\b|\b(?:on\s+a\s+)?weekday\s+(?:it\s+is|then|it['’]s)\b|\bnot\s+doing\s+it\s+(?:then|at\s+the\s+weekend|on\s+a\s+(?:sunday|saturday))\b|\bif\s+(?:they|she|he|you|the\s+customer)\s+(?:want|wants|fancy|fancies|need|needs|go\s+for|goes\s+for)\b/iu;
const hourlyThen = new RegExp(`^[^.!?]{0,90}?\\bthen\\s+(?:£\\s?\\d[\\d,.]*|\\d[\\d,.]*|${word}(?:[\\s-]+${word}){0,3})\\s*(?:pounds?|quid)?\\s*(?:an?|per)\\s+hour\\b`, "iu");
const callOut = /\b(?:call[\s-]?outs?|first\s+hour)\b/iu;

// #1351 pre-review A, P1-1: a question never passes the 500-character cap; the quoted words are trimmed to fit
// (and never end on half a surrogate pair).
const fitQuestion = (said: string, rest: string) => {
  const excerpt = said.slice(0, Math.max(0, 500 - "You said “".length - rest.length));
  return `You said “${/[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt}${rest}`;
};

/** Prices whose basis (each or all, a multiplier, an hourly rate after a call-out) is left unsettled. */
export function rateBasisHolds(text: string, readAmounts: (value: string) => Amount[]): RateBasisHold[] {
  if (text.length > 50_000) return [];
  const found = readAmounts(text).filter((amount): amount is Amount & { pence: number } => amount.pence !== null);
  const holds: RateBasisHold[] = [];
  // Sentence stops in order, walked once with the amounts (linear at the 50,000-character input limit).
  const stops = [...text.matchAll(/[.!?]/gu)].map(match => match.index);
  let stop = 0;
  found.forEach((amount, index) => {
    const end = amount.index + amount.text.length;
    const after = text.slice(end, end + 160);
    if (perAfter.test(after)) return;
    const nextStart = found[index + 1]?.index ?? text.length;
    const until = text.slice(end, Math.min(nextStart, end + 200));
    while (stop < stops.length && stops[stop]! < amount.index) stop += 1;
    // The sentence the price is said in, but never more than 200 characters back.
    const sentenceStart = Math.max(stop ? stops[stop - 1]! + 1 : 0, amount.index - 200);
    const said = text.slice(sentenceStart, Math.min(text.length, end + 120)).trim();
    const money = amount.text.trim().slice(0, 80);
    // #1351 pre-review A, P2-2: a multiplier said before the price counts only when no other price comes between them
    // ("Sunday work is double, fit new toilet £150 and fit outside light £120" opens the £150 alone).
    const previousEnd = index ? found[index - 1]!.index + found[index - 1]!.text.length : 0;
    const multiplierBefore = previousEnd <= sentenceStart && multiplier.test(text.slice(sentenceStart, amount.index));
    let question: string | null = null;
    if (countAfter.test(after)) {
      question = fitQuestion(said, `”. Is ${money} for each one or for all of them? Confirm before quoting.`);
    } else if ((multiplier.test(until) || multiplierBefore) && !ordinaryDay.test(text.slice(sentenceStart, Math.min(text.length, end + 200)))) {
      question = fitQuestion(said, `”. A different rate (such as double for a weekend) was said, so ${money} is not kept as the price. Confirm the price before quoting.`);
    } else if (hourlyThen.test(after) && callOut.test(text.slice(sentenceStart, end + 90))) {
      question = fitQuestion(said, `”. An hourly rate follows the call-out, so ${money} is not kept as the whole price. Confirm the total before quoting.`);
    }
    if (question) holds.push({ priceStart: amount.index, priceEnd: end, pence: amount.pence, question });
  });
  return holds;
}

/** The hold (holds are in text order) whose price this saved value was read from, if any. */
export function heldRateBasis(holds: readonly RateBasisHold[], value: number | null,
  provenance: { kind: string; span?: { start: number; end: number } }): RateBasisHold | undefined {
  const span = provenance.kind === "extracted" ? provenance.span : undefined;
  if (value === null || !span || !holds.length) return undefined;
  let low = 0, high = holds.length;
  while (low < high) { const middle = (low + high) >> 1; if (holds[middle]!.priceEnd <= span.start) low = middle + 1; else high = middle; }
  for (let at = low; at < holds.length && holds[at]!.priceStart < span.end; at += 1) if (holds[at]!.pence === value) return holds[at];
  return undefined;
}

/** Opens each line whose price is held; asks each hold's question once. */
export function applyRateBasisHolds<L extends { unitPricePence: { value: number | null; provenance: { kind: string; span?: { start: number; end: number } } } }>(
  holds: readonly RateBasisHold[], lines: L[], open: (line: L) => L): { lines: L[]; questions: string[] } {
  if (!holds.length) return { lines, questions: [] };
  const asked = new Set<RateBasisHold>();
  const out = lines.map(line => {
    const hold = heldRateBasis(holds, line.unitPricePence.value, line.unitPricePence.provenance);
    if (!hold) return line;
    asked.add(hold);
    return open(line);
  });
  return { lines: out, questions: holds.filter(hold => asked.has(hold)).map(hold => hold.question) };
}
