import { extractCaptureFixture } from "../capture.js";
import { readFileSync } from "node:fs";
import { evaluateDraftQuote, M1_QUOTE_POLICY, toJobRecordProposal, type QuoteLine } from "@jobguard/core";
import { amountAccounting } from "./amount-accounting.js";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { beforeAll, describe, expect, it } from "vitest";
import { loadHistorical, outcome, priceChanges, expectHistoricalOutcome } from "./test/plain-draft-oracle.js";
import { readers, questionsOf } from "./no-punctuation.js";

let previous: Awaited<ReturnType<typeof loadHistorical>>;
beforeAll(async () => { previous = await loadHistorical("33ba1ff6"); });
const workCases = [
  "Make that wall good after the rewire £200. Paint the hall £300.",
  "Replace the back door £400 then make that fence secure £150",
  ...["fence safe", "roof watertight", "floor level", "panel flush"].map(work => `Fit door £100 and make that ${work} £200`),
  ...["wall good", "opening wider", "cupboard door shut properly", "fence secure"].flatMap(work =>
    ["and", "then", "and then", "next", "also", ";", "."].map(join => `Fit door £100${/[;.]/u.test(join) ? "" : " "}${join} make that ${work} £200`)),
];
describe("RT-FIX-19", () => {
  // Coordinator ruling (1 Dec 10:40, rt-fix-17 b284af58a merge): work said after "make that" may correct the price before
  // it, so it is an open, unpriced line with a "more work or a correction?" question. No make-that amount is kept, and
  // every amount said is still quoted in a question (amount accounting stays clean).
  it.each(workCases)("asks about make-that work instead of pricing it: %s", text => {
    const said = (/£(\d+)(?![\d,])\.?\s*$/u.exec(text.replace(/\. Paint the hall £300\.$/u, "")) ?? [])[1];
    for (const [name, read] of Object.entries(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value), name).not.toContain(Number(said) * 100);
      expect(questionsOf(actual).some(q => /correction/iu.test(q)), name).toBe(true);
      expect(amountAccounting(actual, text).issues, name).toEqual([]);
    }
  });
  it("keeps the room-prefixed units' make-that work open and asked", () => {
    const text = "Kitchen fit units £1,200 and make that cupboard door shut properly £50";
    for (const read of Object.values(readers)) {
      const output = read(text);
      expect(output.lines.map(line => line.unitPricePence.value)).not.toContain(5000);
      expect(output.lines.some(line => /cupboard door shut properly/u.test(line.description.value))).toBe(true);
      expect(amountAccounting(output, text).issues).toEqual([]);
    }
  });
  it.each(["Cancel that door.", "Cancel the door at £100."])("cancels only the named target: %s", cancellation => {
    const text = `Fit door £100. Paint wall £300. ${cancellation}`;
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
      expect(questionsOf(actual).some(q => /spoken correction/iu.test(q))).toBe(true);
    }
  });
  it.each(Object.keys(readers) as (keyof typeof readers)[])("%s cancels the back door without clearing the door frame", name => {
    const text = "Replace the back door £100. Paint the door frame £50. Cancel the back door.";
    const actual = readers[name](text);
    expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([null, 5000]);
    expect(questionsOf(actual).some(question => /spoken correction.*cancel the back door/iu.test(question))).toBe(true);
    expect(amountAccounting(actual, text)).toEqual({
      said: 2, fixed: 1, open: 1, saidPence: 15000n, fixedPence: 5000n, openPence: 10000n, issues: [],
    });
  });
  it.each(Object.keys(readers) as (keyof typeof readers)[])("%s asks which door is cancelled without dropping either price", name => {
    const text = "Fit the kitchen door £100. Fit the bathroom door £120. Cancel the door.";
    const actual = readers[name](text);
    expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([10000, 12000]);
    expect(questionsOf(actual).some(question => /cancel/iu.test(question)
      && /fit the kitchen door/iu.test(question) && /fit the bathroom door/iu.test(question))).toBe(true);
    for (const [index, amount] of ["£100", "£120"].entries())
      expect(actual.lines[index]!.unitPricePence.value !== null || questionsOf(actual).some(question => question.includes(amount))).toBe(true);
    expect(amountAccounting(actual, text)).toEqual({
      said: 2, fixed: 2, open: 0, saidPence: 22000n, fixedPence: 22000n, openPence: 0n, issues: [],
    });
  });
  it.each([
    "Fit the kitchen door £100. Fit the bathroom door £120. Cancel the rear door.",
    "Fit the kitchen door £100. Paint the kitchen door £120. Cancel the kitchen door.",
  ])("keeps partial and tied named cancellations open: %s", text => {
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([10000, 12000]);
      const question = questionsOf(actual).find(question => /^Confirm cancellation/u.test(question));
      expect(question).toContain("fit the kitchen door");
      expect(question).toContain(text.includes("bathroom") ? "fit the bathroom door" : "paint the kitchen door");
      expect(amountAccounting(actual, text).issues).toEqual([]);
    }
  });
  it.each(["Cancel that.", "Cancel the fence."])("keeps the last-item fallback when no name matches: %s", cancellation => {
    for (const read of Object.values(readers)) {
      const text = `Fit door £100. Paint wall £300. ${cancellation}`;
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([10000, null]);
      expect(questionsOf(actual).some(question => /spoken correction/iu.test(question))).toBe(true);
      expect(amountAccounting(actual, text).issues).toEqual([]);
    }
  });
  it("does not read work after a malformed correction amount as its named target", () => {
    const text = "Fit latch £100. Tile floor £120. Scratch that t£200 and tile floor £120.";
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([10000, null]);
      expect(questionsOf(actual).some(question => /spoken correction/iu.test(question))).toBe(true);
      expect(amountAccounting(actual, text).issues).toEqual([]);
    }
  });
  it("holds both corrected amounts in exactly one question through all readers", () => {
    const text = "fit door £100 actually £200 then paint wall £300";
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
      for (const amount of ["£100", "£200"]) expect(questionsOf(actual).filter(q => q.includes(amount))).toHaveLength(1);
    }
  });
  it("removes a repeated price question from an independently supplied checked draft", () => {
    const text = "fit door £100 actually £200 then paint wall £300";
    const { timeline: _timeline, ...draft } = readSpokenJob("nopunc", text);
    draft.questions.push({ text: "Confirm price: fit door £100 actually £200", lineIndex: 0 });
    const output = checkSpokenNumbers(draft, text);
    for (const amount of ["£100", "£200"]) expect(questionsOf(output).filter(q => q.includes(amount))).toHaveLength(1);
  });
  it("rejects a description-only mutation with an attribution allowance and no source", () => {
    const original = outcome(() => readers.capture("fit door £100"));
    const actual = { output: readers.capture("fit door £100") };
    actual.output.lines[0]!.description.value = "paint wall";
    expect(() => expectHistoricalOutcome("mutation", actual, original, { strictExceptions: [], openFindings: [] },
      priceChanges(actual, original).newlyAttributed)).toThrow(/source text required/u);
  });
});

const demoInputs = JSON.parse(readFileSync(new URL("../../../../docs/fixtures/small-builder-demo-inputs.json", import.meta.url), "utf8")) as {
  recipes: { family: string; source: { text: string } }[] };
const shadowSource = demoInputs.recipes.find(recipe => recipe.family === "shadow-30000")!.source.text;
const fixedSource = (title: string) => shadowSource.replace(/^JOB:.*$/mu, `JOB: ${title}`);

// Corpus-shaped golden kept here with RT19's exact all-reader assertions.
const decoratingGolden = {
  id: "RT-FIX-19-R2-decorating",
  transcript: "Paint the hall, stairs and landing for Mr Example at 9 Notreal Road, two coats, woodwork in gloss, should be about 900 quid, four days.",
  expect: {
    title: "Paint the hall, stairs and landing",
    lines: [
      { description: "Paint the hall, stairs and landing, two coats", unitPricePence: null },
      { description: "woodwork in gloss", unitPricePence: null },
    ],
    questionsInclude: ["900 quid"],
  },
};

describe("RT-FIX-19 repair 2 punctuated title golden", () => {
  it.each(Object.keys(readers) as (keyof typeof readers)[])("%s keeps the title, open work and approximate amount", name => {
    const output = readers[name](decoratingGolden.transcript);
    expect(output.title.value).toBe(decoratingGolden.expect.title);
    expect(output.title.provenance).toEqual({ kind: "extracted", span: {
      sourceId: "nopunc", sourceVersion: 1, start: 0, end: decoratingGolden.expect.title.length,
    } });
    expect(output.lines.map(line => ({ description: line.description.value, unitPricePence: line.unitPricePence.value })))
      .toEqual(decoratingGolden.expect.lines);
    expect(output.wholeJobPrice).toBeFalsy();
    if ("areaPrices" in output) expect(output.areaPrices).toEqual([]);
    for (const words of decoratingGolden.expect.questionsInclude)
      expect(questionsOf(output).filter(question => question.includes(words))).toHaveLength(1);
    if (name === "capture") expect(questionsOf(output)).toContain(
      "You said “should be about 900 quid”. Add a price to each line, or put it on one line.");
    expect(amountAccounting(output, decoratingGolden.transcript)).toEqual({
      said: 1, fixed: 0, open: 1, saidPence: 90000n, fixedPence: 0n, openPence: 90000n, issues: [],
    });
  });
  it.each([
    "in the kitchen fit new units two thousand pounds and in the bathroom tile the floor five hundred pounds and move two sockets ninety pounds and in the hallway paint the walls six hundred pounds",
    "Paint the hall £900. Paint the stairs £200.",
    "Paint the hall nine hundred pounds. Paint the stairs £200.",
    "Paint the hall. Paint the stairs £200.",
    "Paint the hall £900 for Mr Example at 9 Notreal Road. Paint the stairs £200.",
    "Paint the hall three grand for Mr Example at 9 Notreal Road. Paint the stairs £200.",
  ])("keeps room cues and priced opening clauses out of the title: %s", text => {
    for (const read of Object.values(readers)) expect(read(text).title.value).toBe("Work described in your words");
  });
});

describe("RT-FIX-19 repair 1 title total", () => {
  it.each(Object.keys(readers) as (keyof typeof readers)[])("accounts for the matching title once without adding it to review or quote: %s", async name => {
    const { runningTotal } = await import(/* @vite-ignore */ new URL("../../../../apps/web/app/ui/review-pricing.ts", import.meta.url).href);
    const output = readers[name](shadowSource);
    expect(questionsOf(output)).toEqual(["Confirm disposal and waste allowance"]);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual(Array(5).fill(600000));
    const start = shadowSource.indexOf("£30,000");
    expect(output.wholeJobPrice).toEqual({ pence: 3000000, provenance: { kind: "extracted",
      span: { sourceId: "nopunc", sourceVersion: 1, start, end: start + "£30,000".length } } });
    const proposal = "areas" in output ? toJobRecordProposal(output) : output;
    expect(proposal.wholeJobPrice).toEqual(output.wholeJobPrice);
    expect(proposal.questions.map(q => q.question.value)).toEqual(["Confirm disposal and waste allowance"]);
    const reviewRows = proposal.lines.map(line => ({ quantity: line.quantity.value,
      unitPricePence: line.unitPricePence.value, disposition: "accepted" }));
    expect(runningTotal(reviewRows)).toMatchObject({ pence: 3000000, complete: true, counted: 5 });
    const quoteLines: QuoteLine[] = proposal.lines.map((line, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      scopeItemId: `00000000-0000-4000-8000-${String(i + 11).padStart(12, "0")}`,
      scopeRevisionId: `00000000-0000-4000-8000-${String(i + 21).padStart(12, "0")}`,
      description: line.description.value, origin: "captured", included: true, exclusionReason: null,
      quantity: line.quantity.value, unit: line.unit.value, unitRatePence: line.unitPricePence.value,
      discountPercent: "0", taxTreatment: M1_QUOTE_POLICY.taxTreatment, rateProvenance: "entered", category: null, region: null,
    }));
    const quote = evaluateDraftQuote({ currency: "GBP", taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, lines: quoteLines });
    expect(quote.totals.subtotal.pence).toBe(3000000);
    expect(quote.totals.net.pence).toBe(3000000);
    const ledger = amountAccounting(output, shadowSource);
    expect(ledger.issues).toEqual([]);
    expect(ledger.fixed + ledger.open).toBe(ledger.said);
    // Six source occurrences: the stated total plus five rates. This is an evidence sum, not a quote total.
    expect(ledger.fixedPence + ledger.openPence).toBe(6000000n);
    expect(ledger.fixedPence + ledger.openPence).toBe(ledger.saidPence);
  });
  it.each([
    "JOB: Patel kitchen £5,000",
    fixedSource("Final Check £30,000 job").replace("£6000.00", "£5999.99"),
    fixedSource("Final Check £30,000 job").replace(" | £6000.00", ""),
    ...["About", "Around", "Roughly", "Approx", "Approximately", "From", "Up to"].map(prefix => fixedSource(`${prefix} £30,000 job`)),
    ...["+VAT", "inc VAT", "excluding VAT"].map(suffix => fixedSource(`Final Check £30,000 ${suffix} job`)),
    fixedSource("Final Check £30,000 to £35,000 job"),
    fixedSource("Final Check £30,000-35000 job"),
    fixedSource("Final Check £30,000 to 35000 job"),
    fixedSource("Final Check £30,000 and £30,000 job"),
  ])("keeps unresolved title amounts open: %s", text => {
    for (const [name, read] of Object.entries(readers)) {
      const output = read(text);
      expect(questionsOf(output).some(q => /Which work is this price for/u.test(q) && /£(?:30,000|5,000)/u.test(q)), name).toBe(true);
      expect(output.wholeJobPrice, name).toBeFalsy();
      const ledger = amountAccounting(output, text);
      expect(ledger.issues, name).toEqual([]);
      expect(ledger.fixedPence + ledger.openPence, name).toBe(ledger.saidPence);
    }
  });
  it("does not mistake a title's ordinary to for a price range", () => {
    // rt-fix-17 2fa4add94 merge: header words outside the closed job-name vocabulary keep the question, so this title
    // amount is asked about on its own (never as a range "to £30,000") and is not the whole-job price.
    const text = fixedSource("Extension To Kitchen £30,000 total");
    for (const read of Object.values(readers)) {
      const output = read(text);
      expect("wholeJobPrice" in output ? output.wholeJobPrice ?? null : null).toBeNull();
      expect(questionsOf(output).filter(q => q.includes("£30,000"))).toEqual([expect.stringMatching(/^You said “£30,000” \(source characters \d+-\d+\)/u)]);
      expect(amountAccounting(output, text).issues).toEqual([]);
    }
  });
  it("preserves the cited total through the gateway proposal schema", async () => {
    const proposal = await extractCaptureFixture("nopunc", shadowSource, "title-sum-match");
    expect(proposal.wholeJobPrice?.pence).toBe(3000000);
    expect(proposal.lines).toHaveLength(5);
    expect(proposal.questions.map(q => q.question.value)).toEqual(["Confirm disposal and waste allowance"]);
  });
  it("does not trust a mutated structured price or title total in the checked reader", () => {
    for (const target of ["line", "whole"] as const) {
      const { timeline: _timeline, ...draft } = readSpokenJob("nopunc", shadowSource);
      if (target === "line") draft.lines[0]!.unitPricePence.value = 700000;
      else draft.wholeJobPrice!.pence = 6000000;
      const checked = checkSpokenNumbers(draft, shadowSource);
      if (target === "line") expect(checked.lines[0]!.unitPricePence.value).toBeNull();
      else expect(checked.wholeJobPrice).toBeNull();
    }
  });
  it("multiplies quantity by unit price before comparing the title", () => {
    const text = "JOB: Lounge Refurb £30,000 total\nITEM: Paint walls | QTY: 5 | £6000.00";
    for (const read of Object.values(readers)) {
      const output = read(text);
      expect(output.wholeJobPrice?.pence).toBe(3000000);
      expect(output.lines[0]!.quantity.value).toBe("5");
      expect(questionsOf(output)).toEqual(["Confirm disposal and waste allowance"]);
      expect(amountAccounting(output, text).issues).toEqual([]);
    }
  });
});
