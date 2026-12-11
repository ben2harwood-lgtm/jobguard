import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";

// XM-5 (8 Dec 2026 cross-model stress test): a minimum charge, an insurance excess or a deposit is never saved as the
// price of the work. It only opens the row and asks; no figure is ever worked out.
const prices = (text: string) => [parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)];
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];
const asks = (text: string) => questions(text).some(question => /minimum charge, not the price|insurance excess|sounds like a deposit/u.test(question));

describe("XM-5 a minimum charge, excess or deposit is never the work's price", () => {
  it.each([
    ["a minimum charge", "Fix a dripping tap at the let on Mill Road, my minimum charge is sixty pounds, should only be twenty minutes though.", 6000],
    ["a minimum call-out", "My minimum call-out is eighty five pounds, I'll be fitting a new door handle.", 8500],
    ["a minimum charge said first", "Minimum charge is sixty pounds, the dripping tap washer took ten minutes. Then fit the curtain pole forty quid.", 6000],
    ["the excess, that's", "Burst pipe in the hall, strip out and dry out comes to eleven hundred pounds. Insurer pays the lot bar the excess, that's three hundred pounds and the tenant pays that.", 30000],
    ["above the first", "Water damage claim, insurer pays everything above the first one hundred and fifty pounds. Lifting and relaying the laminate in the hall, three hundred and sixty two pounds fifty.", 15000],
    ["a bare excess", "Excess £250. Fit the new door, three hundred pounds.", 25000],
    ["an insurance excess with a colon", "Insurance excess: £250. Fit the new door, three hundred pounds.", 25000],
    ["their excess, that's", "Their excess, that's £250. Repair the ceiling £1,200.", 25000],
    ["the min", "Fix the tap, the min is sixty pounds.", 6000],
    ["a price with the excess taken off", "Patch plaster the hallway where the loss adjuster has marked it, two hundred and thirty pounds, take off the first hundred for the excess so the invoice is one thirty.", 23000],
  ] as const)("%s", (_name, text, held) => {
    for (const read of prices(text)) expect(read).not.toContain(held);
    expect(asks(text)).toBe(true);
  });

  it("keeps the firm price beside a minimum charge", () => {
    const text = "Minimum charge is sixty pounds, the dripping tap washer took ten minutes. Then fit the curtain pole forty quid.";
    for (const read of prices(text)) expect(read).toContain(4000);
  });

  it.each([
    ["a price that is the minimum work", "Replace the washing machine hose, thirty eight pounds fitted."],
    ["a deposit taken off nothing", "Fit the new kitchen, four thousand two hundred pounds."],
    ["first fix", "First fix electrics in the extension, eight hundred and fifty pounds."],
    ["an excess word as plain English", "Cut back the excess sealant round the bath, forty five pounds."],
    ["the excess as a thing to trim", "Trim the excess £45."],
    ["the excess pipework taken away", "Cap off the old radiator, sixty pounds, take away the excess pipework."],
  ])("%s keeps its price", (_name, text) => {
    expect(asks(text)).toBe(false);
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}my minimum charge is nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence for coming out.`;
    expect(questions(text).every(question => question.length <= 500)).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-5")).resolves.toBeDefined();
  });
});
