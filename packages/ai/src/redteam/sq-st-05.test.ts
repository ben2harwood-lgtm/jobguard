import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

// SQ-ST-05 (7 Dec stress test, app_wrong-f6): a price changed or left unsure after it was said ("£2,600. Hang on,
// £2,800", "seventy pounds or was it ninety, I'll check", "Item two again, six hundred and fifteen") is never kept as
// the first figure: the row stays with its price open and the builder is asked.
const sourceId = "00000000-0000-4000-8000-000000000001";
const cases = loadSqSt("SQ-ST-05-corrections.v1.json");

describe("SQ-ST-05 a changed or unsure price is never kept as the first figure", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});

const prices = async (text: string) => {
  const proposal = await extractCaptureFixture(sourceId, text, "sq-st-05");
  const reader = readSpokenJob(sourceId, text);
  return [proposal.lines.map(line => line.unitPricePence.value), reader.lines.map(line => line.unitPricePence.value)];
};

describe("SQ-ST-05 changed prices ask; other remarks change nothing", () => {
  it.each([
    ["Combi boiler swap, two thousand six hundred pounds. Hang on, two thousand eight hundred, it's the bigger model. Power flush, three hundred and fifty pounds.", 260000],
    ["Hang five internal doors at sixty-five pounds a door, or was it seventy, I'll check my sheet. Fit new skirting in the lounge, two hundred and forty pounds.", 6500],
    ["Re-grout the shower, a hundred and ninety pounds. Replace cracked tiles, thirty pounds, or say forty, for the three of them.", 3000],
  ])("%s", async (text, first) => {
    for (const row of await prices(text)) expect(row).not.toContain(first);
  });
  it.each([
    // A count or measure, a repeat and a figure for the lot keep every price.
    ["Lay a gravel driveway, three thousand five hundred pounds. Edging along both sides, forty metres at twelve pounds a metre. No hang on, it's thirty metres, not forty.", [1200]],
    ["Item one, skim the bedroom ceiling, three hundred and forty pounds. Item two, skim the box room walls, five hundred and sixty pounds. Item one again, the bedroom ceiling, that's three forty like I said.", [34000, 56000]],
    ["Fit the worktop, three hundred pounds. Hang the door, eighty pounds. That's three eighty, call it three fifty for the lot.", [30000, 8000]],
  ])("keeps: %s", async (text, kept) => {
    for (const row of await prices(text)) for (const value of kept) expect(row).toContain(value);
  });
});

// #1315 pre-review P1-1: a long run-on correction still gives a question inside the 500-character limit.
it("SQ-ST-05 a long correction sentence keeps the question within 500 characters", async () => {
  const text = `Combi boiler swap in the upstairs airing cupboard with a new magnetic filter and a smart thermostat in the lounge, £2,600. Hang on, £2,800, it's the bigger model${" and the customer wants it all finished before the family come over for christmas".repeat(6)}. Power flush, £350.`;
  const proposal = await extractCaptureFixture(sourceId, text, "sq-st-05-long");
  const reader = readSpokenJob(sourceId, text);
  for (const question of [...proposal.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)]) expect(question.length).toBeLessThanOrEqual(500);
  expect(proposal.lines.map(line => line.unitPricePence.value)).not.toContain(260000);
  expect(reader.lines.map(line => line.unitPricePence.value)).not.toContain(260000);
});

// #1315 desktop round 1: a named change goes to the row it names in full; a remark that is not about money changes nothing.
describe("SQ-ST-05 named targets and non-price remarks", () => {
  it.each([
    ["kitchen", "Kitchen. Fit door £200.", 0, [null]],
    ["kitchen", "Kitchen. Fit door £200. Lounge. Fit door £300.", 0, [null, 30000]],
    ["lounge", "Kitchen. Fit door £200. Lounge. Fit door £300.", 1, [20000, null]],
  ] as const)("SQ-25 asks about the %s door after %s", async (room, work, index, expected) => {
    const correction = `Knock the ${room} door down to £90`;
    const text = `${work} ${correction}.`;
    const proposal = await extractCaptureFixture(sourceId, text, "sq-25");
    const reader = readSpokenJob(sourceId, text);
    for (const result of [proposal, reader]) {
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual(expected);
    }
    expect(reader.lines[index]?.areaKey).toBe(room);
    expect(reader.questions).toContainEqual(expect.objectContaining({ lineIndex: index, text: expect.stringContaining(correction) }));
    expect(proposal.questions.map(item => item.question.value)).toContainEqual(expect.stringContaining(correction));
  });

  it("SQ-25 keeps demolition work priced for £90", async () => {
    const text = "Kitchen. Fit door £200. Lounge. Fit door £300. Knock the kitchen wall down for £90.";
    for (const row of await prices(text)) expect(row).toEqual([20000, 30000, 9000]);
  });

  it.each([
    ["Fit kitchen door £100. Fit lounge door £200. Knock the kitchen door down to £90.", 10000, [20000]],
    // r2 P1-1: an unpriced nearest row does not hide the named one; r2 P1-2: a decimal price is one sentence.
    ["Fit kitchen door £100. Fit lounge door. Knock the kitchen door down to £90.", 10000, []],
    ["Fit door £100.50. Knock the door down to £90. Paint the gate £60.", 10050, [6000]],
    // r3: a three-letter name, a room heading said before the row, and "all in" after a named row.
    ["Fit hob £100. Fit oven £200. Knock the hob down to £90.", 10000, [20000]],
    ["Kitchen. Fit door £100. Lounge. Fit door £200. Knock the kitchen door down to £90.", 10000, [20000]],
    ["Kitchen. Fit door £100. Lounge. Fit door £200. Knock the lounge door down to £90.", 20000, [10000]],
    ["Fit kitchen door £100. Fit lounge door £200. Knock the kitchen door down to £90 all in.", 10000, [20000]],
  ])("asks for the named row: %s", async (text, open, kept) => {
    for (const row of await prices(text)) {
      expect(row).not.toContain(open);
      for (const value of kept) expect(row).toContain(value);
    }
  });
  it.each([
    ["Fit door £100. I'll check the measurements. Paint the gate £60.", [10000, 6000]],
    ["Hang the door £120, I'll check the hinges when I'm there. Paint the gate £60.", [12000, 6000]],
    // r2 P2: "or maybe Tuesday" is about the day, not the price.
    ["Fit door £100. Or maybe Tuesday. Paint gate £60.", [10000, 6000]],
    // r4 P2: "knock it down to £250 for the lot" is a figure for the lot, not a row's change.
    ["Fit door £100. Paint gate £200. Knock it down to £250 for the lot.", [10000, 20000]],
  ])("keeps: %s", async (text, kept) => {
    for (const row of await prices(text)) for (const value of kept) expect(row).toContain(value);
  });
});
