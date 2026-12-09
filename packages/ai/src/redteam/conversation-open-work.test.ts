import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob, understoodLabels } from "../context-reader.js";

const source = "00000000-0000-4000-8000-000000000001";

function expectOpenWork(text: string, descriptions: string[], rooms: string[]) {
  const capture = parseCaptureFixture(source, text);
  const context = readSpokenJob(source, text);
  const labels = understoodLabels(source, text, capture.lines.map(line => ({
    description: line.description.value,
    start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null,
  })), context);
  expect(labels.map(label => label.room)).toEqual(rooms);
  expect(context.lines.map(line => context.areas.find(area => area.key === line.areaKey)?.name.value)).toEqual(rooms);
  for (const result of [capture, context]) {
    expect(result.lines.map(line => line.description.value)).toEqual(descriptions);
    expect(result.lines.map(line => line.unitPricePence.value)).toEqual(descriptions.map(() => null));
    for (const { description } of result.lines) {
      expect(description.provenance.kind).toBe("extracted");
      if (description.provenance.kind === "extracted") {
        const { start, end } = description.provenance.span;
        expect(text.slice(start, end)).toBe(description.value);
      }
    }
  }
  expect(capture.questions.map(question => question.question.value).filter(question => /^Confirm price:/u.test(question)))
    .toEqual(descriptions.map(description => `Confirm price: ${description}`));
  expect(context.questions.filter(question => /^Confirm price:/u.test(question.text)))
    .toEqual(descriptions.map((description, lineIndex) => ({ text: `Confirm price: ${description}`, lineIndex })));
  expect(context.areaPrices).toEqual([]);
  expect(context.wholeJobPrice).toBeNull();
}

describe("unpriced conversational work", () => {
  it("keeps a first instruction after a chatty opener and omits location chatter", () => {
    expectOpenWork(
      "Right, through the front door first: ease the sticking latch on the porch door, then rehang the coat hooks in the hall. The old alarm panel's staying where it is; that's just where the cables run.",
      ["ease the sticking latch on the porch door", "rehang the coat hooks in the hall"], ["Porch", "Hall"],
    );
  });

  it("separates requests after a polite lead and leaves drawing references out of the price questions", () => {
    expectOpenWork(
      "In the kitchen, could you swap the cracked sink waste and reseal round the Belfast sink? The cooker stays put, and the little mark on the waste pipe says 22, that's a part marking.",
      ["swap the cracked sink waste", "reseal round the Belfast sink"], ["Kitchen", "Kitchen"],
    );
  });

  it("keeps six actions and the two rooms across conversational restarts", () => {
    const text = "Okay. We need to do in the kitchen. We're fitting the worktop, painting the ceiling. Replacing the cabinet handles. Cabinet handles. 7C4. We're fitting the lock in the hallway. We're fitting the flooring and paint the hall";
    expectOpenWork(text, [
      "fitting the worktop", "painting the ceiling", "Replacing the cabinet handles",
      "fitting the lock in the hallway", "fitting the flooring", "paint the hall",
    ], ["Kitchen", "Kitchen", "Kitchen", "Hallway", "Hallway", "Hallway"]);
    expect(parseCaptureFixture(source, text).questions.map(question => question.question.value)).toContain("What does “7C4” refer to?");
  });

  it("keeps named passive work and separates its independently stated follow-up", () => {
    expectOpenWork(
      "We need the front bedroom wardrobe track refitted and the loose handle tightened. In the study, just fill the old picture holes; that 3B on the tin is the paint code.",
      ["We need the front bedroom wardrobe track refitted", "the loose handle tightened", "fill the old picture holes"], ["Front bedroom", "Front bedroom", "Study"],
    );
  });

  it.each(["No work on the door.", "Leave the door untouched.", "Don't paint the door."])(
    "keeps an overlapping exclusion available for review: %s", exclusion => {
      const text = `Paint the door. ${exclusion} Fix the latch.`;
      const phrase = exclusion.slice(0, -1).toLowerCase();
      for (const result of [
        { lines: parseCaptureFixture(source, text).lines, questions: parseCaptureFixture(source, text).questions.map(q => q.question.value) },
        readSpokenJob(source, text),
      ]) {
        expect([
          ...result.lines.map(line => line.description.value),
          ...result.questions.map(question => typeof question === "string" ? question : question.text),
        ].some(value => value.toLowerCase().includes(phrase))).toBe(true);
      }
    },
  );

  it("omits an unrelated exclusion from the work rows", () => {
    expectOpenWork("Paint the door. No work on the boiler. Fix the latch.",
      ["Paint the door", "Fix the latch"], ["Whole job", "Whole job"]);
  });
});
