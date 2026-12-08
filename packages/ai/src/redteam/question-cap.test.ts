import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

// A row of over ~443 characters followed by "plus materials" or "taps extra" made a 507-character "confirm what the
// stated amount includes" question, past the 500-character question cap, so the saving reader threw (parked with #1317).
const sourceId = "00000000-0000-4000-8000-000000000001";
const work = `Fit ${"the long skirting board ".repeat(19)}in the hall`;
describe("a long priced row with an inclusion tail never makes a question over the cap", () => {
  it.each([`${work} £150 plus materials.`, `${work} £150, taps extra.`, `${work} £150 labour only.`])("%s", async text => {
    const proposal = await extractCaptureFixture(sourceId, text, "question-cap");
    const reader = readSpokenJob(sourceId, text);
    expect(proposal.lines).toHaveLength(1);
    expect(reader.lines).toHaveLength(1);
    for (const value of [...proposal.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)]) expect(value.length).toBeLessThanOrEqual(500);
  });
});

// #1346 review P1: other questions quoting the same long row (deposit, already paid, run-together words) passed the
// cap too; the capture reader's question helper now cuts every question to 500 characters.
describe("every question quoting a long row stays under the cap", () => {
  const row = `Fit ${"the long skirting board ".repeat(18)}in the hall`;
  it.each([`${row} £150 deposit.`, `${row}, customer already paid £100.`, `${row} three hundred poundsfit the light.`,
    `${row} £150 plus VAT, customer already paid £100 deposit.`, `${"Fit 😀 the long skirting board ".repeat(16)} £150 deposit.`])("%s", async text => {
    const proposal = await extractCaptureFixture(sourceId, text, "question-cap");
    const reader = readSpokenJob(sourceId, text);
    for (const value of [...proposal.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)]) expect(value.length).toBeLessThanOrEqual(500);
  });
});
