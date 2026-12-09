import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";

// XM-6 (8 Dec 2026 cross-model stress test): a supplier's price, or a material the builder isn't charging for, is never
// saved as the price of the work. It only opens the row and asks; no figure is ever worked out.
const prices = (text: string) => [parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)];
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];
const asks = (text: string) => questions(text).some(question => /supplier's price|aren't charging for/u.test(question));

describe("XM-6 a supplier's price or uncharged material is never the work's price", () => {
  it.each([
    ["a supplier wants", "Wickes want sixty quid for the tap but I'll do you the supply and fit for ninety five", 6000],
    ["a supplier has it at", "Worktop fitting, Howdens has the oak at four hundred pounds, I'll fit it for two hundred and twenty pounds, and the sink cutout is forty pounds.", 40000],
    ["a supplier's item is", "Hanging six rolls of wallpaper at nineteen pounds a roll. Screwfix caulk is eight pounds, I won't charge for it.", 800],
    ["at the merchant", "Skim the lounge ceiling, one hundred and seventy six pounds. Bonding bags are eleven pounds at the merchant, not charging you for those separately.", 1100],
    ["their price not mine", "Fitting the worktops, seven hundred and twenty pounds. Magnet sell the same job for nine hundred pounds but that's their price not mine.", 90000],
    ["what the customer is buying", "Fit curtain poles, four at twenty two pounds each. The IKEA ones at nine pounds are what she's buying herself.", 900],
  ] as const)("%s", (_name, text, held) => {
    for (const read of prices(text)) expect(read).not.toContain(held);
    expect(asks(text)).toBe(true);
  });

  it.each([
    ["a supplier named in the work", "Supply and fit the Howdens kitchen, one thousand nine hundred and fifty pounds."],
    ["labour with the customer buying the material", "Lay the laminate, three hundred and fifty pounds labour, they're buying it themselves."],
    ["run-on speech naming a new thing", "fitting the units is one thousand two hundred pounds the laminate theyre getting themselves from wickes cutting and fitting the worktop three hundred and twenty pounds"],
    ["a supplier's tap fitted", "Fit the Screwfix tap, sixty pounds."],
  ])("%s keeps its price", (_name, text) => {
    expect(asks(text)).toBe(false);
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}Wickes want nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence for the suite but I'll do you supply and fit for less.`;
    expect(questions(text).every(question => question.length <= 500)).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-6")).resolves.toBeDefined();
  });
});
