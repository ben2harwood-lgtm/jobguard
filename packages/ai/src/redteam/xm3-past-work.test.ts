import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { openPastWorkProposal, saidAsPastWork } from "../past-work.js";

// XM-3 (8 Dec cross-model stress test, SQ-ST-07): work said as already done or already charged is not part of this
// quote. Its price is opened with one question; nothing is ever set.
const sourceId = "00000000-0000-4000-8000-000000000001";
async function prices(text: string) {
  const capture = await extractCaptureFixture(sourceId, text, "xm3"), reader = readSpokenJob(sourceId, text);
  return { capture: capture.lines.map(line => line.unitPricePence.value), reader: reader.lines.map(line => line.unitPricePence.value),
    asked: capture.questions.map(item => item.question.value).filter(value => /already done or charged/u.test(value)) };
}
const at = (text: string, said: string) => { const start = text.indexOf(said); return { start, end: start + said.length }; };

describe("XM-3 past or already-charged work is asked, never saved", () => {
  it.each([
    ["Boiler service was done in January, one hundred and ten pounds. Today, new isolation valve, thirty-eight pounds.", "one hundred and ten pounds"],
    ["Masking tape and dust sheets I already charged, twelve pounds. New: two coats on the stairwell walls, three hundred and sixty pounds.", "twelve pounds"],
    ["Bathroom: stripped out Monday, two hundred quid, already invoiced. New toilet, three hundred and fifty pounds.", "two hundred quid"],
    ["Took forty pounds cash for the call out already. Now the Part P notification, seventy five pounds.", "forty pounds"],
    ["Grouting's done, that was three hundred pounds last week. New job is the splashback, £420.", "three hundred pounds"],
    ["Plastering the hall is half done, I've charged four hundred pounds for that so far. Remaining is the landing, three hundred and eighty pounds.", "four hundred pounds"],
    ["Tap's done, £80.", "£80"],
    ["We put the tap in last week for £80.", "£80"],
    ["Tap £80, already invoiced.", "£80"],
    // Re-check of the narrowing: a job-verb row's own past words still count.
    ["Fit the tap £90, already done.", "£90"],
    ["Fit the tap, done last week, £90.", "£90"],
    ["Fit the tap £90, which I did yesterday.", "£90"],
    ["Repair the gutter £120, did that yesterday.", "£120"],
    ["Fix the leak, sixty quid, did it yesterday.", "sixty quid"],
    ["Tile the floor £600, which we did last week.", "£600"],
    ["Change the washer, done Monday, £20.", "£20"],
    ["Replace the boiler £1,800, invoiced on Monday.", "£1,800"],
    ["Fit the tap £90, settled at the time.", "£90"],
    ["Fit the tap £90, charged last week.", "£90"],
    ["The grouting £300 was done last week.", "£300"],
    ["Callout £40, took it in cash yesterday.", "£40"],
    ["Boiler service £90, done yesterday, will invoice.", "£90"],
    ["Rewire the kitchen £2,000, done last month.", "£2,000"],
    ["Refit the bathroom £4,000, finished in March.", "£4,000"],
    ["Redo the patio £400, did it last week.", "£400"],
    ["Renew the seal £40, did that yesterday.", "£40"],
    ["Repaint the hall £300, which we did last week.", "£300"],
    ["Tap £80, we did it last week.", "£80"],
    ["Fit the tap £90, I did it yesterday.", "£90"],
    ["Repair the gutter £120, we fitted it Monday.", "£120"],
    ["Redo the patio £400, we did it last week.", "£400"],
    ["Redo the patio £400, it was finished last week.", "£400"],
    ["Redo the patio £400, it was all fitted in March.", "£400"],
  ])("%s", (text, said) => { expect(saidAsPastWork(text, at(text, said))).toBe(true); });

  it("opens the past row and keeps the new work's price in both readers", async () => {
    const got = await prices("Fixed the tap last week for twenty-five quid. Today, change the toilet seat for fifteen pounds.");
    expect(got.capture).not.toContain(2500);
    expect(got.reader).not.toContain(2500);
    expect(got.capture).toContain(1500);
    expect(got.asked).toHaveLength(1);
  });

  it.each([
    ["Fit the new door next week, ninety pounds.", "ninety pounds"],
    ["The call out was sixty pounds and they've paid that already, so fit the new oven housing, one hundred and sixty pounds.", "one hundred and sixty pounds"],
    ["Supply and fit the worktop, £1,260, fit the sink and hob, £320, they've paid a deposit of £500 already.", "£320"],
    ["Replace the outside tap, sixty five quid, cash in hand fine.", "sixty five quid"],
    ["Fit the door they've already bought, ninety pounds.", "ninety pounds"],
    ["call out was thirty quid they've already paid that fix the leaking radiator valve sixty five quid", "sixty five quid"],
    ["I've already done the first fix. Second fix is forty-five pounds an hour.", "forty-five pounds"],
    ["Tile the bathroom floor £600, the screed was done yesterday.", "£600"],
    ["Hang the new doors £400, frames already fitted.", "£400"],
    ["Fit new tap £90, I'll have it done by Tuesday.", "£90"],
    ["Fit new tap £90, should be done Tuesday.", "£90"],
    ["Paint the hall £300, same as we did last time.", "£300"],
    ["Fit the tap £90, the old one was fitted in March.", "£90"],
    ["Fit the tap £90, it was leaking last week.", "£90"],
    ["Second fix electrics £600, first fix was done last week.", "£600"],
    ["Redo the plastering that was skimmed last month, £600.", "£600"],
    ["Customer said last Tuesday they want the hall painted, £300.", "£300"],
    ["Fit the boiler £1,800, invoiced on completion.", "£1,800"],
    ["Fit the boiler £1,800, that's settled then.", "£1,800"],
    ["Repaint the hall £300, it was painted badly last year.", "£300"],
    ["Fit the tap £90, the old one was fitted in March.", "£90"],
  ])("leaves new work alone: %s", (text, said) => { expect(saidAsPastWork(text, at(text, said))).toBe(false); });

  it("stays linear on a long run-on note full of cues", async () => {
    const text = "fixed the tap last week already paid fit a door £40 ".repeat(900);
    const proposal = parseCaptureFixture(sourceId, text);
    // Time the pass itself (the readers' own time on long notes is covered elsewhere).
    openPastWorkProposal(text, proposal);
    const began = performance.now();
    openPastWorkProposal(text, proposal);
    expect(performance.now() - began).toBeLessThan(250);
  });
});
