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
// #1365 desktop review round 4 P2-7: only XM-5's own explanation counts, never a question that quotes the words.
const xm5Ask = /sounds like (?:your minimum charge|an insurance excess or the part the insurer doesn['’]t pay|a deposit), not the price/u;
const ownAsk: Record<string, readonly string[]> = {
  "a minimum charge": ["capture"], "a minimum charge said first": ["capture"], "the excess, that's": ["capture"],
  "above the first": ["reader"], "an excess with pence": ["capture"], "an excess said as a bare room total": ["reader"],
  "a spoken minimum said after the amount": ["capture"], "a minimum in quid said after the amount": ["capture"],
  "an insurance excess payable by the customer": ["capture"], "an amount said to be the insurance excess": ["capture"],
  "an insurance excess label after the amount": ["capture"], "an insurance excess that applies": ["capture"], "a minimum said after the amount": ["capture"],
  "an amount said to be his insurance excess": ["capture"], "an amount said to be her excess": ["capture"],
  "an insurance excess in total": ["reader"],
  "a grouped amount said to be his insurance excess": ["capture"],
};
const opened: Record<string, readonly string[]> = {
  "Replace the washing machine hose, thirty eight pounds fitted.": ["reader"],
  "First fix electrics in the extension, eight hundred and fifty pounds.": ["capture"],
  "Trim the excess £45.": ["capture"],
};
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
    // Desktop review #1365 round 3 P1-1 to P1-5.
    ["the minimum restated in full", "Fix the tap, my minimum charge is £60. That is just the minimum.", 6000, "£60"],
    ["the minimum restated with 'll", "Fix the tap, my minimum charge is £60. That'll only be the minimum.", 6000, "£60"],
    ["an excess after a semicolon", "Repair the ceiling £1,200; Excess £250", 25000, "£250"],
    ["an insurance excess label after the amount", "Repair the ceiling, £250 insurance excess. Fit the door £300.", 25000, "£250"],
    ["an excess taken off with pence", "Repair the ceiling £1,200, take off £100.00 for the excess.", 120000, "£1,200"],
    ["an excess said as a bare room total", "Paint the bathroom walls. Insurance excess is 250 in total for the bathroom.", 25000, "250"],
    // Desktop review #1365 round 4 P1-1 to P1-3 and P1-5.
    ["the minimum restated as that amount", "Fix the tap, my minimum charge is £60. That amount is just the minimum.", 6000, "£60"],
    ["an insurance excess that applies", "Repair the ceiling, £250 insurance excess applies. Fit the door £300.", 25000, "£250"],
    ["an insurance excess of", "Repair the ceiling with an insurance excess of £250. Fit the door £300.", 25000, "£250"],
    ["a minimum said after the amount", "Fix the tap, £60 is my minimum charge. Fit the door £300.", 6000, "£60"],
    ["a minimum with no space after the full stop", "Fix the tap, my minimum charge is £60.Fit the door £300.", 6000, "£60"],
    // Desktop review #1365 round 5 P1-1, P1-2, P1-4 and P1-5.
    ["a spoken minimum said after the amount", "Fix the tap, sixty pounds is my minimum charge. Fit the door £300.", 6000, "sixty pounds"],
    ["a minimum in quid said after the amount", "Fix the tap, sixty quid is my minimum charge. Fit the door £300.", 6000, "sixty quid"],
    ["the minimum waived", "Fix the tap, my minimum charge is £60. I won't charge the minimum on this one.", 6000, "£60"],
    ["an insurance excess payable by the customer", "Repair the ceiling, £250 insurance excess payable by the customer. Fit the door £300.", 25000, "£250"],
    // Desktop review #1365 round 6 P1-2 and P1-3.
    ["the minimum waived with not going to", "Fix the tap, my minimum charge is £60. I'm not going to charge the minimum on this one.", 6000, "£60"],
    ["an amount said to be the insurance excess", "Repair the ceiling, £250 is the insurance excess. Fit the door £300.", 25000, "£250"],
    ["a minimum for the job", "Fix the tap, my minimum charge for the job is £60. Fit the door £300.", 6000, "£60"],
    ["a pause before the minimum's amount", "Fix the tap, my minimum charge, sixty pounds. Fit the door £300.", 6000, "sixty pounds"],
    // Desktop review #1365 round 7 P1-2 and P1-3: a minimum is released only on an affirmative statement; an amount whose own
    // clause names someone's or an insurance excess is held.
    ["the minimum waived with not to", "Fix the tap, my minimum charge is £60. I've decided not to charge the minimum.", 6000, "£60"],
    ["the minimum asked about", "Fix the tap, my minimum charge is £60. Should I charge the minimum?", 6000, "£60"],
    ["an amount said to be his insurance excess", "Repair the ceiling, £250 is his insurance excess. Fit the door £300.", 25000, "£250"],
    ["an amount said to be her excess", "Repair the ceiling, £250 is her excess. Fit the door £300.", 25000, "£250"],
    ["an insurance excess in total", "Repair the ceiling, £250 insurance excess in total. Fit the door £300.", 25000, "£250"],
    // Desktop review #1365 round 8 P1-1 to P1-3.
    ["the minimum asked about with can", "Fix the tap, my minimum charge is £60. Can I charge the minimum?", 6000, "£60"],
    ["the minimum asked about with do", "Fix the tap, my minimum charge is £60. Do I charge the minimum?", 6000, "£60"],
    ["a grouped amount said to be his insurance excess", "Repair the ceiling, £1,000 is his insurance excess. Fit the door £300.", 100000, "£1,000"],
    ["a deposit named in the next sentence", "Fit the front door for £100. That's just the deposit. Paint the gate £60.", 10000, "£100"],
    ["a minimum named in the next sentence", "Fit the front door for £100. That is the minimum charge. Paint the gate £60.", 10000, "£100"],
  ] as const)("%s", (_name, text, held, said) => {
    for (const read of readers(text)) {
      expect(read.prices, read.name).not.toContain(held);
      expect(read.rooms, read.name).not.toContain(held);
      expect(read.whole, read.name).not.toBe(held);
      // Its own XM-5 question, or (where an earlier check already opened the row) that check's question about these words.
      expect(read.questions.some(question => xm5Ask.test(question) || question.includes(said)), `${read.name} asks`).toBe(true);
    }
    // Desktop review round 3 P2-8: each reader is pinned on its own. Where another of that reader's checks already opened the
    // row (its own question quotes the words), only the other reader asks the XM-5 question; every other case asks it in both.
    const own = ownAsk[_name] ?? ["capture", "reader"];
    for (const read of readers(text)) expect(read.questions.some(question => xm5Ask.test(question)), `${read.name} XM-5`).toBe(own.includes(read.name));
  });

  // Each reader keeps the other work's exact price beside the held amount.
  it.each([
    ["Repair the ceiling £1,200\nExcess £250", [120000]],
    ["Repair the ceiling, £250.00 excess. Fit the door £300.", [30000]],
    ["Minimum charge is sixty pounds, the dripping tap washer took ten minutes. Then fit the curtain pole forty quid.", [4000]],
    ["Fit the front door lock, thirty five pounds, they've paid a ten pound deposit already. Paint the gate, sixty pounds.", [6000]],
    ["Repair the ceiling, £250 insurance excess. Fit the door £300.", [30000]],
    ["Fit the front door for £100. That's just the deposit. Paint the gate £60.", [6000]],
  ] as const)("keeps the other work's price: %s", (text, kept) => {
    for (const read of readers(text)) {
      expect(read.prices.filter(price => price !== null), read.name).toEqual(kept);
      expect(read.prices, read.name).not.toContain(1000);
    }
  });

  // Desktop review round 3 P2-8: a recognised £10 deposit is never a price, and each reader asks about it.
  it("a £10 deposit is asked about, never priced", () => {
    const text = "Fit the front door lock, £35. They've paid a £10 deposit already. Paint the gate, £60.";
    for (const read of readers(text)) {
      expect(read.prices, read.name).not.toContain(1000);
      expect(read.rooms, read.name).not.toContain(1000);
      expect(read.whole, read.name).not.toBe(1000);
      expect(read.prices.filter(price => price !== null), read.name).toEqual([3500, 6000]);
      expect(read.questions.some(question => question.includes("£10")), read.name).toBe(true);
    }
  });

  // Desktop review round 3 P2-6: excess soil is material, never an insurance excess. Reader A keeps £80; Reader B already
  // opens that row on v2/main with its own "Confirm price" question.
  it("excess soil is material, not an insurance excess", () => {
    const text = "Remove the spoil, £80 for the excess soil. Paint the gate, sixty pounds.";
    const [capture, reader] = readers(text);
    expect(capture!.prices).toEqual([8000, 6000]);
    expect(reader!.prices).toEqual([null, 6000]);
    expect(reader!.questions.some(question => question.startsWith("Confirm price: Remove the spoil, £80"))).toBe(true);
    expect(asksAny(text)).toBe(false);
  });

  // Desktop review round 4: the door's own price is kept beside each held amount above.
  it.each([
    "Repair the ceiling, £250 insurance excess applies. Fit the door £300.",
    "Repair the ceiling with an insurance excess of £250. Fit the door £300.",
    "Fix the tap, £60 is my minimum charge. Fit the door £300.",
    "Fix the tap, my minimum charge is £60.Fit the door £300.",
  ])("only the other work's price survives: %s", text => {
    for (const read of readers(text)) expect(read.prices.filter(price => price !== null), read.name).toEqual([30000]);
  });

  // Desktop review round 5 P1-3 and P2-6: an excess and a minimum said as competing room totals (with "in total"), or an
  // excess said as a whole-job total, are never offered as the price.
  it.each([
    "Paint the bathroom walls. The insurance excess for the bathroom is £250 in total. My minimum charge is £100 all in for the bathroom.",
    "Paint the bathroom walls. Insurance excess is £250 in total for the bathroom. My minimum charge is £100 all in for the bathroom.",
    "Paint the bathroom walls. Insurance excess is £250 in total.",
    // Round 6 P1-1: a room said inside the minimum's label, both orders.
    "Paint the bathroom walls. Insurance excess is £250 in total for the bathroom. My minimum charge for the bathroom is £100 all in.",
    "Paint the bathroom walls. My minimum charge for the bathroom is £100 all in. Insurance excess is £250 in total for the bathroom.",
    // Round 8 P2-4: a room total said to include the excess is not the excess; the two room totals still conflict.
    "Paint the bathroom walls. Bathroom all in £800 including the insurance excess. Bathroom all in £600.",
    // Round 9 P2-5: "which includes".
    "Paint the bathroom walls. Bathroom all in £800 which includes the insurance excess. Bathroom all in £600.",
    "Paint the bathroom walls. Bathroom all in £800 and the insurance excess is included. Bathroom all in £600.",
    // Round 11 P2-5: an excess said beside a price ("and the insurance excess is separate") is not that price.
    "Paint the bathroom walls. Bathroom all in £800 and the insurance excess is separate. Bathroom all in £600.",
    // Round 7 P1-1: "will be", both orders.
    "Paint the bathroom walls. Insurance excess will be £250 in total for the bathroom. My minimum charge is £100 all in for the bathroom.",
    "Paint the bathroom walls. My minimum charge is £100 all in for the bathroom. Insurance excess will be £250 in total for the bathroom.",
  ])("neither held total is offered: %s", text => {
    for (const read of readers(text)) {
      expect(read.rooms, read.name).toEqual([]);
      expect(read.whole, read.name).toBeNull();
      expect(read.prices.filter(price => price !== null), read.name).toEqual([]);
    }
  });

  // Desktop review round 6 P2-7: an excess said "in total" for a room, in either order, never knocks out the room's own total.
  it.each([
    "Paint the bathroom walls. Insurance excess is £250 in total for the bathroom. Bathroom all in £800.",
    "Paint the bathroom walls. Bathroom all in £800. Insurance excess is £250 in total for the bathroom.",
  ])("a room's own total is kept beside an excess said in total: %s", text => {
    expect(readers(text)[1]!.rooms).toEqual([80000]);
  });

  // Desktop review round 3 P2-7: an excess said for a room never knocks out the room's own total.
  it("a room's own total is kept beside its insurance excess", () => {
    const text = "Paint the bathroom walls. Insurance excess is £250 for the bathroom. Bathroom all in £800.";
    const reader = readers(text)[1]!;
    expect(reader.rooms).toEqual([80000]);
    expect(reader.questions.some(question => question.includes("£250"))).toBe(true);
  });

  it.each([
    ["a price that is the minimum work", "Replace the washing machine hose, thirty eight pounds fitted.", 3800],
    ["a plain price with no deposit", "Fit the new kitchen, four thousand two hundred pounds.", 420000],
    ["first fix", "First fix electrics in the extension, eight hundred and fifty pounds.", 85000],
    ["an excess word as plain English", "Cut back the excess sealant round the bath, forty five pounds.", 4500],
    ["the excess as a thing to trim", "Trim the excess £45.", 4500],
    ["the excess pipework taken away", "Cap off the old radiator, sixty pounds, take away the excess pipework.", 6000],
    ["the minimum said to be the price", "Changing the tap washer will just be the minimum, my minimum charge is £60.", 6000],
    // Desktop review round 7 P2-4: a minimum quantity before a pause is not a minimum charge.
    ["a minimum quantity before a pause", "Paint the walls, two coats minimum, £250.", 25000],
    ["the next sentence says the minimum is the price", "Our minimum charge is seventy five pounds. Changing the tap washer in the landlord's bathroom will just be the minimum.", 7500],
  ] as const)("%s keeps its price", (_name, text, kept) => {
    // XM-5 holds nothing here; each reader's own other checks may still open a one-line note.
    expect(asksAny(text)).toBe(false);
    for (const read of readers(text)) expect(read.prices.filter(price => price !== null && price !== kept), read.name).toEqual([]);
    // Desktop review round 3 P2-8: each reader is pinned on its own (a reader whose other checks open the row on v2/main
    // already is listed).
    for (const read of readers(text)) expect(read.prices.filter(price => price !== null), read.name).toEqual(opened[text]?.includes(read.name) ? [] : [kept]);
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
