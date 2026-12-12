import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { openPastWorkProposal, pastWorkQuestion, saidAsPastWork } from "../past-work.js";
import { amountAccounting } from "./amount-accounting.js";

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
    ["I've already done the first fix. Second fix is forty-five pounds an hour.", "forty-five pounds"],
  ])("leaves new work alone: %s", (text, said) => { expect(saidAsPastWork(text, at(text, said))).toBe(false); });

  it.each([
    // Round 5 narrowing (coordinator, 12 Dec): any past-work or billing word in the price's sentence opens it, with no
    // word order or negation read. These used to be kept and are now asked (over-asking is accepted; a billed price kept
    // without asking is not).
    ["The call out was sixty pounds and they've paid that already, so fit the new oven housing, one hundred and sixty pounds.", "one hundred and sixty pounds"],
    ["Supply and fit the worktop, £1,260, fit the sink and hob, £320, they've paid a deposit of £500 already.", "£320"],
    ["Replace the outside tap, sixty five quid, cash in hand fine.", "sixty five quid"],
    ["Fit the door they've already bought, ninety pounds.", "ninety pounds"],
    ["call out was thirty quid they've already paid that fix the leaking radiator valve sixty five quid", "sixty five quid"],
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
  ])("asks when its sentence has a past-work word: %s", (text, said) => { expect(saidAsPastWork(text, at(text, said))).toBe(true); });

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

describe("XM-3 Codex round 1", () => {
  const amountsOf = (questions: readonly string[]) => questions.filter(value => /already done or charged/u.test(value));
  it("P1-1: \"I've charged that\" opens the price in both readers", async () => {
    const got = await prices("Fit the tap £90, I've charged that.");
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]); expect(got.asked).toHaveLength(1);
  });

  it("P1-2: a later price never hides an earlier price's own \"already invoiced\"", async () => {
    // Round 5 narrowing: every price in the sentence is opened.
    const got = await prices("Fit the tap £90, already invoiced, and fit the sink £150.");
    expect(got.capture).toEqual([null, null]); expect(got.reader).toEqual([null, null]);
  });

  it("P1-3: \"I've put … in already\" is past work (SQ-ST-07 batch-xm-0147-19)", async () => {
    const text = "I've put the first fix in already, that was three hundred and sixty pounds, so second fix is two hundred and ninety-five pounds, and the extractor fan is forty-two pounds fifty.";
    const got = await prices(text);
    expect(got.capture).not.toContain(36000); expect(got.reader).not.toContain(36000);
    expect(got.asked.some(value => value.includes("“three hundred and sixty pounds”"))).toBe(true);
  });

  it("P1-4: a time word inside the cue doesn't cut it off", async () => {
    const got = await prices("Fit the tap, already done today, £90.");
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]);
    // Round 5 narrowing: new work in the same sentence as a past-work word is asked too.
    expect((await prices("Fixed the tap yesterday, today fit the sink £150.")).reader).toEqual([null]);
    expect((await prices("Fixed the tap yesterday. Today fit the sink £150.")).reader).toEqual([15000]);
  });

  it("P2-5: a total that no longer adds up is dropped; a room price said as past work is dropped and asked", async () => {
    const capture = await extractCaptureFixture(sourceId, "JOB: Kitchen £300 total\nITEM: Fit door already done | £300", "xm3");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(capture.wholeJobPrice).toBeUndefined();
    const text = "Kitchen: fit units £900, tiling £400. Kitchen all in £1,300, already invoiced.";
    const reader = readSpokenJob(sourceId, text);
    expect(reader.areaPrices).toEqual([]);
    expect(reader.questions.some(question => question.areaKey !== undefined && question.text.includes("“£1,300”"))).toBe(true);
  });

  it("P2-6: an unsure count is still found when the row is also past work", async () => {
    const text = "Tile the floor, already done, 12 square metres at £40 per square metre.";
    const unsure = [at(text, "12")];
    const capture = parseCaptureFixture(sourceId, text, { unsure });
    const reader = readSpokenJob(sourceId, text, { unsure });
    for (const line of [...capture.lines, ...reader.lines]) { expect(line.unitPricePence.value).toBeNull(); expect(line.quantity.value).toBeNull(); }
  });

  it("P2-7: the question quotes the opened amount and where it was said", async () => {
    const text = "Fit the tap, already done, £90.";
    const got = await prices(text);
    expect(amountsOf(got.asked)).toEqual([expect.stringContaining(`“£90” (source characters ${text.indexOf("£90") + 1}-${text.indexOf("£90") + 3})`)]);
    for (const output of [await extractCaptureFixture(sourceId, text, "xm3"), readSpokenJob(sourceId, text)]) {
      expect(amountAccounting(output, text).issues).toEqual([]);
      expect(amountAccounting(output, text).open).toBe(1);
    }
  });

  it("P2-8: scheduled work with a describing word is new work", async () => {
    for (const text of ["Fit a fixed shower screen on Monday for £300.", "Paint the painted radiator on Friday, £60."]) {
      const got = await prices(text);
      expect(got.reader, text).not.toContain(null);
      expect(got.asked, text).toHaveLength(0);
    }
  });
});

describe("XM-3 Codex round 2", () => {
  it.each([
    ["P1-1", "Fit the tap £90, I've billed that."],
    ["P1-2", "Fit the tap £90, it was already invoiced."],
    ["P1-3", "Fit the tap, which I did yesterday, £90."],
    ["P1-4", "Fit the tap tomorrow for £90, already invoiced."],
  ])("%s: %s opens £90 in both readers", async (_, text) => {
    const got = await prices(text);
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]); expect(got.asked).toHaveLength(1);
  });

  it("P1-3: a clause about what the thing went through before is still background", async () => {
    // Round 5 narrowing: asked, not kept.
    expect((await prices("Redo the plastering that was skimmed last month, £600.")).reader).toEqual([null]);
  });

  it("P2-5: a total that no longer matches its rows is asked, citing where it was said", async () => {
    const text = "JOB: Kitchen £300 total\nITEM: Fit door already done | £100\nITEM: Paint walls | £200";
    const capture = await extractCaptureFixture(sourceId, text, "xm3");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null, 20000]);
    expect(capture.wholeJobPrice).toBeUndefined();
    const at = text.indexOf("£300");
    expect(capture.questions.filter(item => item.question.value.includes(`“£300” (source characters ${at + 1}-${at + 4})`))).toHaveLength(1);
    expect(amountAccounting(capture, text).issues).toEqual([]);
  });

  it("P2-6: \"fixed price\" on scheduled work is not work done", async () => {
    const got = await prices("Fit the tap on Monday, fixed price £90.");
    expect(got.capture).toEqual([9000]); expect(got.reader).toEqual([9000]); expect(got.asked).toHaveLength(0);
  });

  it("P3-7: a question never ends on half an emoji", () => {
    const description = `${"x".repeat(119)}😀 tap`;
    const question = pastWorkQuestion(description, "£90", { start: 0, end: 3 });
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(question)).toBe(false);
  });
});

describe("XM-3 Codex round 3", () => {
  it("P1-1: a billing cue stays with its own price when the next work starts on a verb the check didn't know", async () => {
    const got = await prices("Fit the tap £90, already invoiced, wire the fan £150.");
    expect(got.capture).toEqual([null, null]); expect(got.reader).toEqual([null, null]); expect(got.asked).toHaveLength(2);
  });
  it.each([
    ["P1-2", "Fit the tap £90, it's already invoiced."],
    ["P1-2", "Fit the tap £90, I have billed that."],
    ["P1-3", "Fit the tap, which was already invoiced, £90."],
    ["P1-4", "Tile the floor, already done, 12.5 square metres at £40 per square metre."],
  ])("%s: %s opens the price in both readers", async (_, text) => {
    const got = await prices(text);
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]); expect(got.asked).toHaveLength(1);
  });
  it("P2-7: a room price over a row just opened is asked, never offered", () => {
    const text = "Kitchen. Fit the tap £90, already invoiced. Fit the sink £150. Kitchen all in £240.";
    const reader = readSpokenJob(sourceId, text);
    expect(reader.areaPrices).toEqual([]);
    expect(reader.questions.some(item => /^The room price “£240” \(source characters /u.test(item.text))).toBe(true);
    expect(readSpokenJob(sourceId, "Kitchen. Fit the tap £90. Fit the sink £150. Kitchen all in £240.").areaPrices).toHaveLength(1);
  });
});

describe("XM-3 Codex round 4", () => {
  it("P1-1: the billing cue stays with its own price before \"sand the door\"", async () => {
    const got = await prices("Fit the tap £90, already invoiced, sand the door £150.");
    expect(got.capture).toEqual([null, null]); expect(got.reader).toEqual([null, null]);
  });
  it.each([
    ["P1-2", "Fit six doors at fifty pounds a door, already invoiced."],
    ["P1-3", "Fit the tap £90, but I've already invoiced that."],
    ["P1-3", "Fit the tap £90 plus VAT, already invoiced."],
    ["P1-4", "Fit the tap £90, it's already done."],
    ["P1-4", "Fit the tap, which was already done, £90."],
  ])("%s: %s opens the price in both readers", async (_, text) => {
    const got = await prices(text);
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]); expect(got.asked).toHaveLength(1);
  });
  it("P1-5: an ITEM record noted as already invoiced is opened, and its JOB total is asked", async () => {
    const capture = await extractCaptureFixture(sourceId, "JOB: Kitchen £300 total\nITEM: Fit door | £300 | NOTE: already invoiced", "xm3");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(capture.wholeJobPrice ?? null).toBeNull();
  });
  it("P2-6 (round 5 narrowing): a payment term with a billing word is asked, never kept", async () => {
    const got = await prices("Fit the boiler tomorrow for £1,800, it's invoiced on completion.");
    expect(got.capture).toEqual([null]); expect(got.reader).toEqual([null]);
  });
  it("P2-7: a whole-job total over a room price dropped as past work is asked too", () => {
    const reader = readSpokenJob(sourceId, "Bathroom all in £500, already invoiced. Kitchen fit the sink £150. That's £650 for the whole job.");
    expect(reader.areaPrices.some(price => price.pence === 50000)).toBe(false);
    expect(reader.wholeJobPrice).toBeNull();
  });
  it("a billing word after \"but fit the sink\" opens the whole sentence", async () => {
    // Round 5 narrowing: the whole sentence is asked.
    const got = await prices("Fit the tap £90, but fit the sink £150, already invoiced.");
    expect(got.capture).toEqual([null, null]); expect(got.reader).toEqual([null, null]);
  });
});

describe("XM-3 Codex round 5 (narrowed: a past-work or billing word opens every price in its sentence or ITEM row)", () => {
  it.each([
    ["P1-1", "Fit the tap £90, already invoiced, connect the sink £150.", [null, null]],
    ["P1-2", "Fit the tap £90, it's already been invoiced.", [null]],
    ["P1-2", "Fit the tap £90, it has already been invoiced.", [null]],
    ["P1-3", "Fit the tap £90 + VAT, already invoiced.", [null]],
  ] as const)("%s: %s", async (_, text, want) => {
    const got = await prices(text);
    expect(got.capture, text).toEqual(want); expect(got.reader, text).toEqual(want); expect(got.asked.length, text).toBe(want.length);
  });
  it("P1-4: an ITEM note \"done yesterday\" opens the row, and the JOB total goes", async () => {
    const capture = await extractCaptureFixture(sourceId, "JOB: Kitchen £300 total\nITEM: Fit door | £300 | NOTE: done yesterday", "xm3");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(capture.wholeJobPrice ?? null).toBeNull();
  });
  it("P2-5: an unsure past-work price still opens its room total", () => {
    const text = "Kitchen. Fit the tap £90, already invoiced. Fit the sink £150. Kitchen all in £240.";
    const reader = readSpokenJob(sourceId, text, { unsure: [at(text, "£90")] });
    expect(reader.areaPrices).toEqual([]);
    expect(reader.lines.map(line => line.unitPricePence.value)).toEqual([null, 15000]);
  });
  it("P2-6: negation is not read, so \"hasn't been invoiced yet\" is asked, never cleared silently", async () => {
    const capture = await extractCaptureFixture(sourceId, "JOB: Kitchen £300 total\nITEM: Fit door | £300 | NOTE: hasn't been invoiced yet", "xm3");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(capture.questions.some(item => /already done or charged/u.test(item.question.value))).toBe(true);
  });
  it("a sentence with no past-work word keeps its prices", async () => {
    const got = await prices("Fit the tap £90, already invoiced. Connect the sink £150.");
    expect(got.capture).toEqual([null, 15000]); expect(got.reader).toEqual([null, 15000]);
  });
});
