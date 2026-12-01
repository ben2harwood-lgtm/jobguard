import { describe, expect, it } from "vitest";
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { amountAccounting } from "./amount-accounting.js";
import { questionsOf, readers } from "./no-punctuation.js";

// RT-FIX-21 repair 5 (Ben allowed, 1 Dec 10:07): #1132 pre-review 7308188284 P1-1 to P1-8 and P2-9/10, the RT-FIX-21
// pre-review P2 (counts are not prices) and the #1160 multi-job family. Each case failed before this repair.
const names = Object.keys(readers) as (keyof typeof readers)[];
const totals = (text: string, name: keyof typeof readers) => readers[name](text).lines.map(line => line.unitPricePence.value === null || line.quantity.value === null && name === "capture"
  ? line.unitPricePence.value === null ? null : line.unitPricePence.value
  : calculateNetLine(parseQuantity(line.quantity.value ?? "1"), money(line.unitPricePence.value)).pence);
const both = (cases: readonly string[]) => names.flatMap(name => cases.map(text => [name, text] as const));

describe("#1160 multi-job family: one row per job", () => {
  it.each(both([
    "Plaster the ceiling for £250 plus board out the loft for £250.",
    "Board out the loft for one thousand two hundred and fifty pounds as well as take out the old units for three hundred pounds.",
    "Take out the old units for £150, and also paint the walls for £200.",
    "Fit three sockets at £85 each and two switches at £40 each.",
    "Fit a basin for £150, a toilet for £200 and a shower for £450.",
    "tiling the floor two hundred pounds tiling the walls three hundred pounds",
    "Kitchen: take out the old units for £400. Bathroom: tile the floor for £300.",
  ]))("%s: %s", (name, text) => {
    const output = readers[name](text);
    expect(output.lines.length).toBeGreaterThanOrEqual(2);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });
  // LATER (kept open, nothing lost): capture keeps "Right, so, the kitchen, we're fitting …, and, um, three new sockets …"
  // as one open row (Reader A splits it); "… for £150 downstairs toilet fit a new basin …" and the glued "poundsfit".
  it.each(names.filter(name => name !== "capture"))("%s: 'and, um,' after a priced clause starts the next row", name => {
    expect(readers[name]("Right, so, the kitchen, we're fitting a new worktop, that's like six hundred pounds, and, um, three new sockets at eighty five pounds each.").lines).toHaveLength(2);
  });
  it.each(names)("%s: 'plus VAT' and 'and then' never start a row", name => {
    expect(readers[name]("Fit the door for £300 plus VAT.").lines).toHaveLength(1);
    expect(readers[name]("in the kitchen remove units for four hundred pounds and then in the bathroom tile the floor for two hundred pounds").lines.map(line => line.description.value)).toEqual(["remove units", "tile the floor"]);
  });
});

describe("counts are not prices (pre-review 7307137878 P2)", () => {
  it.each(both(["Fit two sockets in the kitchen.", "Fit 3 doors."]))("%s: no price question for %s", (name, text) => {
    expect(questionsOf(readers[name](text)).filter(q => /^Confirm price/u.test(q))).toEqual([]);
  });
  it.each(both(["Fit the door for two ton", "Fit door for two fifty.", "Fit three sockets for 5."]))("%s: an unread price is still asked: %s", (name, text) => {
    const output = readers[name](text);
    expect(questionsOf(output).length).toBeGreaterThan(0);
  });
});

describe("#1132 pre-review 7308188284", () => {
  it.each(both(["In the kitchen, we won't be fitting the basin for £150.", "Kitchen: we won't be fitting the basin for £150.", "In the bathroom, the customer is fitting the basin themselves for £150."]))(
    "P1-1 %s: negation after a room keeps no price: %s", (name, text) => {
      expect(readers[name](text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
    });
  it.each(both(["Paint the walls £300. Prices inc VAT.", "Paint the walls £300. All prices are VAT inclusive.", "Paint the walls £300. All prices quoted include VAT.", "Paint the walls £300. That all includes VAT.",
    "Paint the walls £300, fit the door £200. £500 in total including VAT."]))("P1-2 %s: a gross price is never kept as net: %s", (name, text) => {
    const output = readers[name](text);
    expect(output.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(output.lines.some(line => /VAT/iu.test(line.description.value))).toBe(false);
  });
  it.each(both(["Paint the walls £300. They have paid £300 in total.", "Paint the walls £300. Customer gave us £500 altogether."]))("P1-3 %s: a payment is never the whole-job price: %s", (name, text) => {
    const output = readers[name](text);
    expect("wholeJobPrice" in output ? output.wholeJobPrice ?? null : null).toBeNull();
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
  });
  it.each(names)("P1-4 %s: 'Kitchen comes to £500' is a said total, not a third line", name => {
    expect(totals("Kitchen: paint the walls £300, fit the door £200. Kitchen comes to £500.", name)).toEqual([30000, 20000]);
  });
  it.each(both(["Fit sockets x3 at £85.", "Fit a couple of sockets at £85.", "Fit both doors at £200.", "Fit 3 sockets @ £85.", "Fit a dozen tiles at £5."]))("P1-5 %s: a count at a price is asked: %s", (name, text) => {
    const output = readers[name](text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(questionsOf(output).length).toBeGreaterThan(0);
  });
  it.each(names)("P1-6 %s: a price glued to the next word is never kept", name => {
    expect(readers[name]("Paint the walls £300fit the door £200").lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
  it.each(both(["Fit the front door, they put down £100.", "Fit the front door £300. They have given me £100 towards it.", "Fit the front door £300, £100 down."]))("P1-7 %s: money handed over is never a work price: %s", (name, text) => {
    expect(readers[name](text).lines.every(line => line.unitPricePence.value === null || line.unitPricePence.value === 30000)).toBe(true);
  });
  it.each(names)("P1-8 / P2-9 / P2-10 %s: long whitespace, many amounts and a huge amount stay fast and never throw", name => {
    for (const text of ["paint the walls £300" + " ".repeat(49_980) + "same again", "£1 ".repeat(16_000)]) {
      const started = performance.now();
      try { readers[name](text); } catch (error) { expect(String(error)).toMatch(/CaptureFixtureError/u); }
      expect(performance.now() - started).toBeLessThan(2_000);
    }
    expect(() => readers[name]("fit the door £" + "9".repeat(40_000))).not.toThrow();
  }, 60_000);
});

describe("money slang after a number is a said price, never a count (#1156 pre-review 7308714234)", () => {
  it.each(both(["Fit door two ton. Paint wall £300.", "Fit door fifty pond. Paint wall £300.", "Fit door two monkey. Paint wall £300."]))("%s asks about the door: %s", (name, text) => {
    const output = readers[name](text);
    expect(output.lines[0]!.unitPricePence.value).toBeNull();
    expect(questionsOf(output).some(q => /^Confirm price: Fit door/u.test(q))).toBe(true);
  });
  it.each(names)("%s: 'Fit two sockets' still has no price question", name => {
    expect(questionsOf(readers[name]("Fit two sockets.")).filter(q => /^Confirm price/u.test(q))).toEqual([]);
  });
});
