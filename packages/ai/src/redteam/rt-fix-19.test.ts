import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { beforeAll, describe, expect, it } from "vitest";
import { loadHistorical, outcome, priceChanges, expectHistoricalOutcome } from "./plain-draft-oracle.js";
import { readers, questionsOf } from "./no-punctuation.js";

let previous: Awaited<ReturnType<typeof loadHistorical>>;
beforeAll(async () => { previous = await loadHistorical("33ba1ff6"); });
const workCases = [
  "Make that wall good after the rewire £200. Paint the hall £300.",
  "Replace the back door £400 then make that fence secure £150",
  ...["fence safe", "roof watertight", "floor level", "panel flush"].map(work => `Fit door £100 and make that ${work} £200`),
  ...["wall good", "opening wider", "cupboard door shut properly", "fence secure"].flatMap(work =>
    ["and", "then", "and then", "next", "also", ";", "."].map(join => `Fit door £100${/[;.]/u.test(join) ? "" : " "}${join} make that ${work} £200`)),
];
describe("RT-FIX-19", () => {
  it.each(workCases)("restores ordinary trade work exactly: %s", text => {
    for (const [name, read] of Object.entries(readers)) {
      const old = name === "capture" ? previous.capture("nopunc", text) : previous.reader("nopunc", text);
      const { timeline: _timeline, ...understanding } = old as ReturnType<typeof previous.reader>;
      const expected = name === "checked" ? previous.checked(understanding, text) : old;
      const actual = read(text);
      expect(actual, name).toEqual(expected);
      expect(actual.lines, name).toHaveLength(2);
      expect(questionsOf(actual).filter(q => /correction/iu.test(q)), name).toEqual([]);
    }
  });
  it("keeps the room-prefixed units before ordinary make-that work", () => {
    for (const read of Object.values(readers)) {
      const output = read("Kitchen fit units £1,200 and make that cupboard door shut properly £50");
      expect(output.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
        ["fit units", 120000], ["make that cupboard door shut properly", 5000],
      ]);
    }
  });
  it.each(["Cancel that door.", "Cancel the door at £100."])("cancels only the named target: %s", cancellation => {
    const text = `Fit door £100. Paint wall £300. ${cancellation}`;
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
      expect(questionsOf(actual).some(q => /spoken correction/iu.test(q))).toBe(true);
    }
  });
  it("holds both corrected amounts in exactly one question through all readers", () => {
    const text = "fit door £100 actually £200 then paint wall £300";
    for (const read of Object.values(readers)) {
      const actual = read(text);
      expect(actual.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
      for (const amount of ["£100", "£200"]) expect(questionsOf(actual).filter(q => q.includes(amount))).toHaveLength(1);
    }
  });
  it("removes a repeated price question from an independently supplied checked draft", () => {
    const text = "fit door £100 actually £200 then paint wall £300";
    const { timeline: _timeline, ...draft } = readSpokenJob("nopunc", text);
    draft.questions.push({ text: "Confirm price: fit door £100 actually £200", lineIndex: 0 });
    const output = checkSpokenNumbers(draft, text);
    for (const amount of ["£100", "£200"]) expect(questionsOf(output).filter(q => q.includes(amount))).toHaveLength(1);
  });
  it("rejects a description-only mutation with an attribution allowance and no source", () => {
    const original = outcome(() => readers.capture("fit door £100"));
    const actual = { output: readers.capture("fit door £100") };
    actual.output.lines[0]!.description.value = "paint wall";
    expect(() => expectHistoricalOutcome("mutation", actual, original, { strictExceptions: [], openFindings: [] },
      priceChanges(actual, original).newlyAttributed)).toThrow(/source text required/u);
  });
});
