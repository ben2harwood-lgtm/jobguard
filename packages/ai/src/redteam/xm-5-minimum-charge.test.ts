import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";
import { isMinimumChargeHeld, minimumChargeHolds } from "../minimum-charge-holds.js";

// XM-5 (8 Dec 2026 cross-model stress test): a minimum charge, an insurance excess or a deposit is never saved as the
// price of the work. It only opens the row and asks; no figure is ever worked out.
// Desktop review P2: each reader is checked on its own (prices, open rows and its own question), never pooled.
const readers = (text: string) => {
  const capture = parseCaptureFixture("s", text), reader = readSpokenJob("s", text);
  return [
    { name: "capture", prices: capture.lines.map(line => line.unitPricePence.value), rooms: [] as number[],
      whole: capture.wholeJobPrice?.pence ?? null, questions: capture.questions.map(question => question.question.value) },
    { name: "reader", prices: reader.lines.map(line => line.unitPricePence.value), rooms: reader.areaPrices.map(price => price.pence),
      whole: reader.wholeJobPrice?.pence ?? null, questions: reader.questions.map(question => question.text) },
  ];
};
const xm5Ask = /minimum charge, not the price|insurance excess|sounds like a deposit/u;
const asksAny = (text: string) => readers(text).some(read => read.questions.some(question => xm5Ask.test(question)));

describe("XM-5 a minimum charge, excess or deposit is never the work's price", () => {
  it.each([
    ["a minimum charge", "Fix a dripping tap at the let on Mill Road, my minimum charge is sixty pounds, should only be twenty minutes though.", 6000, "sixty pounds"],
    ["a minimum call-out", "My minimum call-out is eighty five pounds, I'll be fitting a new door handle.", 8500, "eighty five pounds"],
    ["a minimum charge said first", "Minimum charge is sixty pounds, the dripping tap washer took ten minutes. Then fit the curtain pole forty quid.", 6000, "sixty pounds"],
    ["the excess, that's", "Burst pipe in the hall, strip out and dry out comes to eleven hundred pounds. Insurer pays the lot bar the excess, that's three hundred pounds and the tenant pays that.", 30000, "three hundred pounds"],
    ["above the first", "Water damage claim, insurer pays everything above the first one hundred and fifty pounds. Lifting and relaying the laminate in the hall, three hundred and sixty two pounds fifty.", 15000, "one hundred and fifty pounds"],
    ["a bare excess", "Excess £250. Fit the new door, three hundred pounds.", 25000, "£250"],
    ["an insurance excess with a colon", "Insurance excess: £250. Fit the new door, three hundred pounds.", 25000, "£250"],
    ["their excess, that's", "Their excess, that's £250. Repair the ceiling £1,200.", 25000, "£250"],
    ["the min", "Fix the tap, the min is sixty pounds.", 6000, "sixty pounds"],
    ["a price with the excess taken off", "Patch plaster the hallway where the loss adjuster has marked it, two hundred and thirty pounds, take off the first hundred for the excess so the invoice is one thirty.", 23000, "two hundred and thirty pounds"],
    // Desktop review #1365 P1-1 to P1-4.
    ["an excess on the next line", "Repair the ceiling £1,200\nExcess £250", 25000, "£250"],
    ["an excess with pence", "Repair the ceiling, £250.00 excess. Fit the door £300.", 25000, "£250.00"],
    ["the excess taken off with no insurance word", "Patch plaster the hallway, £230, take off the first hundred for the excess.", 23000, "£230"],
    ["the minimum said again", "Fix the tap, my minimum charge is £60. That's just the minimum.", 6000, "£60"],
    ["a minimum charge with a colon", "Fix the tap, minimum charge: £60", 6000, "£60"],
    ["a minimum call-out charge", "Fix the tap, my minimum call-out charge is £85", 8500, "£85"],
  ] as const)("%s", (_name, text, held, said) => {
    for (const read of readers(text)) {
      expect(read.prices, read.name).not.toContain(held);
      expect(read.rooms, read.name).not.toContain(held);
      expect(read.whole, read.name).not.toBe(held);
      // Its own XM-5 question, or (where an earlier check already opened the row) that check's question about these words.
      expect(read.questions.some(question => xm5Ask.test(question) || question.includes(said)), `${read.name} asks`).toBe(true);
    }
    expect(readers(text).some(read => read.questions.some(question => xm5Ask.test(question)))).toBe(true);
  });

  // Each reader keeps the other work's exact price beside the held amount.
  it.each([
    ["Repair the ceiling £1,200\nExcess £250", [120000]],
    ["Repair the ceiling, £250.00 excess. Fit the door £300.", [30000]],
    ["Minimum charge is sixty pounds, the dripping tap washer took ten minutes. Then fit the curtain pole forty quid.", [4000]],
    ["Fit the front door lock, thirty five pounds, they've paid a ten pound deposit already. Paint the gate, sixty pounds.", [6000]],
  ] as const)("keeps the other work's price: %s", (text, kept) => {
    for (const read of readers(text)) {
      expect(read.prices.filter(price => price !== null), read.name).toEqual(kept);
      expect(read.prices, read.name).not.toContain(1000);
    }
  });

  it.each([
    ["a price that is the minimum work", "Replace the washing machine hose, thirty eight pounds fitted.", 3800],
    ["a plain price with no deposit", "Fit the new kitchen, four thousand two hundred pounds.", 420000],
    ["first fix", "First fix electrics in the extension, eight hundred and fifty pounds.", 85000],
    ["an excess word as plain English", "Cut back the excess sealant round the bath, forty five pounds.", 4500],
    ["the excess as a thing to trim", "Trim the excess £45.", 4500],
    ["the excess pipework taken away", "Cap off the old radiator, sixty pounds, take away the excess pipework.", 6000],
    ["the minimum said to be the price", "Changing the tap washer will just be the minimum, my minimum charge is £60.", 6000],
    ["the next sentence says the minimum is the price", "Our minimum charge is seventy five pounds. Changing the tap washer in the landlord's bathroom will just be the minimum.", 7500],
  ] as const)("%s keeps its price", (_name, text, kept) => {
    // XM-5 holds nothing here; each reader's own other checks may still open a one-line note.
    expect(asksAny(text)).toBe(false);
    for (const read of readers(text)) expect(read.prices.filter(price => price !== null && price !== kept), read.name).toEqual([]);
    expect(readers(text).some(read => read.prices.includes(kept))).toBe(true);
  });

  // Desktop review P1-5: a room or whole-job total read from a held amount is held too (same words, same value).
  it("a room or whole-job total from a held amount is held", () => {
    const holds = minimumChargeHolds("Paint the bathroom walls. Insurance excess is £250 in total for the bathroom.", () => [{ text: "£250", index: 46, pence: 25000 }]);
    expect(holds).toHaveLength(1);
    expect(isMinimumChargeHeld(holds, 25000, { kind: "extracted", span: { start: 46, end: 50 } })).toBe(holds[0]);
    expect(isMinimumChargeHeld(holds, 30000, { kind: "extracted", span: { start: 46, end: 50 } })).toBeUndefined();
    expect(isMinimumChargeHeld(holds, 25000, { kind: "extracted", span: { start: 0, end: 10 } })).toBeUndefined();
    expect(isMinimumChargeHeld(holds, 25000, { kind: "defaulted" })).toBeUndefined();
    for (const read of readers("Paint the bathroom walls. Insurance excess is £250 in total for the bathroom.")) {
      expect(read.rooms, read.name).not.toContain(25000);
      expect(read.whole, read.name).not.toBe(25000);
    }
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}my minimum charge is nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence for coming out.`;
    for (const read of readers(text)) expect(read.questions.every(question => question.length <= 500), read.name).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-5")).resolves.toBeDefined();
  });
});
