import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { amountAccounting } from "./amount-accounting.js";

const sourceId = "00000000-0000-4000-8000-000000000001";
const isTotal = (text: string) => text.includes("or a separate item?");

describe("XM-2 possible totals in spoken quotes", () => {
  it.each([
    ["three lines", "Fit door £40. Paint hall £70. Fix gate £23. All that work £133.", [4000, 7000, 2300, null], ["£133.00"]],
    ["coincidental item", "Fit door £10.10. Paint hall £20.23. Fix gate £30.33.", [1010, 2023, null], ["£30.33"]],
    ["one penny out", "Fit door £10.10. Paint hall £20.23. Fix gate £30.34.", [1010, 2023, 3034], []],
    ["no reuse of one row", "Fit door £40. Paint hall £80. Fix gate £80.", [4000, 8000, 8000], []],
    ["two distinct equal prices", "Fit door £80. Paint hall £40. Fix gate £40.", [null, 4000, 4000], ["£80.00"]],
    ["a zero and another equal row", "Fit door £0. Paint hall £10. Fix gate £10.", [0, null, null], ["£10.00", "£10.00"]],
    ["non-adjacent subset", "Fit door £300. Paint hall £90. Fix gate £800. Skim walls £210.", [null, 9000, 80000, 21000], ["£300.00"]],
    ["nested totals", "Fit door £100. Paint hall £200. Fix gate £300. Skim walls £600.", [10000, 20000, null, null], ["£300.00", "£600.00"]],
    ["quantity times rate", "Fit two doors at £50 each. Paint hall £200. Fix gate £300.", [5000, 20000, null], ["£300.00"]],
    ["spoken words", "Skim the ceiling, one hundred and eighty pounds. Walls two hundred and sixty pounds. Together four hundred and forty pounds.", [18000, 26000, null], ["£440.00"]],
  ] as const)("%s", async (_name, text, prices, totals) => {
    const capture = await extractCaptureFixture(sourceId, text, "xm-2");
    const reader = readSpokenJob(sourceId, text);
    for (const output of [capture, reader]) {
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual(prices);
      expect(amountAccounting(output, text).issues).toEqual([]);
    }
    for (const questions of [capture.questions.map(q => q.question.value), reader.questions.map(q => q.text)]) {
      const asked = questions.filter(isTotal);
      expect(asked).toHaveLength(totals.length);
      totals.forEach((total, i) => expect(asked[i]).toContain(`Is ${total} a total`));
    }
    const open = prices.flatMap((price, i) => price === null ? [i] : []);
    expect(reader.questions.filter(q => isTotal(q.text)).map(q => q.lineIndex)).toEqual(open);
    for (const i of open) expect(reader.lines[i]!.priceBasis).toBe("none");
  });

  it.each([["4851", null], ["2500.01", 250001]] as const)("checks all 100 rows within budget, last price £%s", async (last, expected) => {
    const text = Array.from({ length: 100 }, (_, i) => {
      const label = String.fromCharCode(97 + Math.floor(i / 10), 97 + i % 10);
      return `Paint wall panel${label} £${i === 99 ? last : i + 1}.`;
    }).join(" ");
    const start = performance.now();
    const outputs = [await extractCaptureFixture(sourceId, text, "xm-2-limit"), readSpokenJob(sourceId, text)];
    expect(performance.now() - start).toBeLessThan(1500);
    for (const output of outputs) {
      expect(output.lines).toHaveLength(100);
      expect(output.lines.at(-1)!.unitPricePence.value).toBe(expected);
      expect(output.lines.slice(0, 2).map(line => line.unitPricePence.value)).toEqual([100, 200]);
    }
  });
});
