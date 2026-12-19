import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// XM-10 (8 Dec 2026 cross-model stress test, the leftovers): an amount that isn't this customer's price for the work
// (cancelled straight after it was said, money someone else pays, the price without the grant, or one replaced by a
// later price for both jobs) is never saved as the price. It only opens the row and asks.
const prices = (text: string) => [parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)];
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];
const asks = (text: string) => questions(text).some(question =>
  /cancelled after you said it|someone else pays|without the grant or discount|later price for both jobs/u.test(question));

describe("XM-10 an amount that isn't this customer's price is never saved as one", () => {
  it.each([
    ["cancelled after a question", "Garage consumer unit, five hundred pounds. Oh, you're not doing the garage now? Okay cancel that. Shed supply, two hundred and sixty pounds.", 50000, 26000],
    ["scrapped straight after", "Put down the boiler service forty five pounds... actually scrap that, the landlord's using British Gas. Carbon monoxide alarm fit, thirty pounds.", 4500, 3000],
    ["paid by the landlord's agent", "The landlord's agent covers the first two hundred pounds of the leak repair, repair comes to six hundred and thirty pounds in total, plus three visits at forty-five pounds to dry out the wall.", 20000, null],
    ["the price without the grant", "EV charger install is one thousand four hundred pounds without the grant. They've got the grant so for them it's one thousand one hundred pounds.", 140000, 110000],
    ["replaced by a later price for both jobs", "Fix the loose roof tile, it's a hundred and ten pounds. Dave: with the ridge pointing, hundred and fifty. Me: yeah hundred and fifty for the pair of jobs", 11000, null],
  ] as const)("%s", (_name, text, held, kept) => {
    for (const read of prices(text)) {
      expect(read).not.toContain(held);
      if (kept !== null) expect(read).toContain(kept);
    }
    // Every hold asks: a cleared price with no question would be a silent loss.
    expect(asks(text)).toBe(true);
  });

  it.each([
    // Named work between the price and the cancel is what was cancelled.
    ["New oak handrail, one thousand four hundred and fifty pounds. Replace the newel post, two hundred and twenty, scrap that, the newel's fine.", 145000],
    ["Fencing, replace the gravel boards, eighty four pounds, and fit a gate at one hundred and ninety five, scrap that, they've changed their mind on the gate.", 8400],
    ["Fit the gate £60, and drop it off at the tip after.", 6000],
    ["Clear the gutters £80. The landlord pays the bill. Fit new downpipe £120.", 8000],
    ["Fit the door, £300. Paint the gate £60, the gate and door for both jobs.", 30000],
  ])("keeps the price: %s", (text, kept) => {
    expect(prices(text)[0]).toContain(kept);
    expect(asks(text)).toBe(false);
  });

  it("repeated cues stay fast", () => {
    for (const cue of ["£5, scrap that ", "the landlord covers £5 ", "£5 without the grant ", "£5. £6 for both jobs ", "£5 oh? okay ? "]) {
      const text = "Fit the door, forty pounds " + cue.repeat(Math.ceil(49_000 / cue.length));
      for (const read of [(t: string) => parseCaptureFixture("s", t), (t: string) => readSpokenJob("s", t)]) {
        const started = performance.now();
        // Some of these runs are refused as unstructured; only the time matters here.
        try { read(text); } catch { /* refused */ }
        expect(performance.now() - started).toBeLessThan(1_500);
      }
    }
  });

  it("keeps every question inside the 500-character cap", () => {
    const work = "Strip and repaint the long back bedroom wall that has damp patches around the old window frame and skirting ".repeat(4);
    for (const text of [`${work} nine hundred and ninety nine pounds... actually scrap that.`, `The landlord's agent covers the first ${work} two hundred pounds of it.`,
      `${work} one thousand four hundred pounds without the grant.`, `${work} a hundred and ten pounds. Yeah hundred and fifty for the pair of jobs.`]) {
      for (const question of questions(text)) expect(question.length).toBeLessThanOrEqual(500);
    }
  });
});
