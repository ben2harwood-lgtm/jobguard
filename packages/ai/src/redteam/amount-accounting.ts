import { spokenNumbers } from "../context-reader.js";
import { mentionedAmounts, mentionsAmount, ownedAmounts, quotesItsCorrection } from "../capture-fixture-parser.js";
import { questionsOf, type Output } from "./no-punctuation.js";

/** Account by source occurrence, not just numeric value: two equal prices are two
 * mentions. Overlapping fallback spellings describe one occurrence. Questions
 * about VAT/inclusions on a fixed price do not hold an additional open amount. */
export function amountAccounting(output: Output, text: string) {
  const fixed = [...output.lines.map(line => line.unitPricePence),
    ...("areaPrices" in output ? [...output.areaPrices.map(price => ({ value: price.pence, provenance: price.provenance })),
      ] : []),
    ...(output.wholeJobPrice ? [{ value: output.wholeJobPrice.pence, provenance: output.wholeJobPrice.provenance }] : [])]
    .filter(price => price.value !== null);
  // The reader also supports bare literal rates and k/grand totals. Validate
  // their original cited bytes before including them in the source ledger;
  // explicit currency mentions are collected independently of the output.
  const citedBare = fixed.flatMap(price => {
    if (price.provenance.kind !== "extracted") return [];
    const { start, end } = price.provenance.span;
    const words = text.slice(start, end);
    const pence = spokenNumbers.money(words);
    return pence === null ? [] : [{ index: start, text: words, pence }];
  });
  const mentions = [...mentionedAmounts(text), ...citedBare].filter((amount, index, all) => !all.slice(0, index).some(other =>
    other.index < amount.index + amount.text.length && amount.index < other.index + other.text.length));
  const questions = questionsOf(output);
  const repeats = new Map<string, number>();
  for (const amount of mentions) repeats.set(amount.text, (repeats.get(amount.text) ?? 0) + 1);
  const located = questions.map(question => quotesItsCorrection(question, text));
  const owners = ownedAmounts(text, questions.map((question, which) => located[which] ? question : ""), mentions);
  const entries = mentions.map((amount, at) => {
    const prices = fixed.filter(price => price.provenance.kind === "extracted"
      && price.provenance.span.start === amount.index && price.provenance.span.end === amount.index + amount.text.length);
    // RT-FIX-19 round 5: a repeated figure is owned only by a question that cites or quotes that occurrence.
    // RT-FIX-19 round 5: a correction question owns a repeated figure only where it quotes that occurrence.
    // RT-FIX-19 round 7: a quoted correction owns an amount only where its quote locates it.
    const holders = questions.filter((question, which) => owners[which]!.has(at) || mentionsAmount(question, amount.text)
      && !located[which]
      || question.includes(`source characters ${amount.index + 1}-${amount.index + amount.text.length}`));
    // Quantity/VAT/room questions can quote a price as context. Their repeated
    // references do not create more source amounts. A correction and a second
    // price question, however, must never both own the same unresolved amount.
    const duplicate = holders.some(question => /^A spoken correction/u.test(question))
      && holders.some(question => /^Confirm price:/u.test(question));
    return { amount, fixed: prices.length, open: prices.length ? 0 : holders.length ? (duplicate ? 2 : 1) : 0 };
  });
  // RT-FIX-19 round 6: each fixed value must be the pence its own cited words say (a swapped £100/£300 fails).
  const misread = fixed.filter(price => price.provenance.kind === "extracted"
    && spokenNumbers.money(text.slice(price.provenance.span.start, price.provenance.span.end)) !== price.value);
  const unmatched = fixed.filter(price => price.provenance.kind !== "extracted" || !mentions.some(amount =>
    price.provenance.kind === "extracted" && price.provenance.span.start === amount.index
      && price.provenance.span.end === amount.index + amount.text.length));
  return { said: entries.length, fixed: entries.reduce((sum, entry) => sum + entry.fixed, 0),
    open: entries.reduce((sum, entry) => sum + entry.open, 0),
    saidPence: entries.reduce((sum, entry) => sum + BigInt(entry.amount.pence ?? spokenNumbers.money(entry.amount.text) ?? 0), 0n),
    fixedPence: fixed.reduce((sum, price) => sum + BigInt(price.value!), 0n),
    openPence: entries.reduce((sum, entry) => sum + BigInt(entry.amount.pence ?? spokenNumbers.money(entry.amount.text) ?? 0) * BigInt(entry.open), 0n),
    issues: [...entries.filter(entry => entry.fixed + entry.open !== 1).map(entry =>
      `${entry.amount.index}:${entry.amount.text}: fixed=${entry.fixed}, open=${entry.open}`),
      ...unmatched.map(price => `Unmatched fixed price: ${price.value}`),
      ...misread.map(price => `Fixed price ${price.value} differs from its cited words`)] };
}
