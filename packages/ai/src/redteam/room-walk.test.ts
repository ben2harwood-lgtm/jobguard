import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob, understoodLabels } from "../context-reader.js";

// #1179 acceptance: one spoken walk, kitchen -> hall -> back to the kitchen, never touching the screen.
// Expected draft: 4 kitchen handles at £30 each, hall ceiling £200, kitchen worktop £60 (£380). A room change is never work.
const sourceId = "00000000-0000-4000-8000-000000000001";
const read = async (text: string) => {
  const proposal = await extractCaptureFixture(sourceId, text, "room-walk");
  const context = readSpokenJob(sourceId, text);
  return [proposal, context].map(result => {
    const lines = result.lines;
    const labels = understoodLabels(sourceId, text, lines.map(line => ({ description: line.description.value,
      start: line.description.provenance.kind === "extracted" ? line.description.provenance.span.start : null })), context);
    return { lines: lines.map((line, i) => ({ description: line.description.value, price: line.unitPricePence.value, room: labels[i]!.room })),
      questions: "questions" in result ? result.questions.map(q => typeof q === "object" && "question" in q ? q.question.value : (q as { text: string }).text) : [] };
  });
};

describe("a spoken walk that leaves a room and comes back", () => {
  it.each([
    ["punctuated", "Kitchen. Fit four new door handles at thirty pounds each. Now the hall. Skim the ceiling for two hundred pounds. Back in the kitchen. Seal the worktop for sixty pounds."],
    ["digits", "In the kitchen fit 4 new door handles at £30 each. Now the hall, skim the ceiling for £200. Back in the kitchen, seal the worktop for £60."],
    ["on-device words, no punctuation", "kitchen fit four new door handles at thirty pounds each now the hall skim the ceiling for two hundred pounds back in the kitchen seal the worktop for sixty pounds"],
    // Hosted speech (Cloudflare) adds punctuation and digits; commas can cut a room-change word off ("Now, the hall").
    ["hosted, commas", "Kitchen, fit 4 new door handles at 30 pounds each. Now, the hall, skim the ceiling for 200 pounds. Back in the kitchen, seal the worktop for 60 pounds."],
    ["hosted, room said after the cue", "In the kitchen, fit four new door handles at £30 each. Walking into the hall now. Skim the ceiling for £200. Back in the kitchen, seal the worktop for £60."],
    // The live preview walk on 6 Dec, word for word as Cloudflare heard it (it wrote "60 pound", singular).
    ["hosted, live preview walk", "I'm in the kitchen now. Fit 4 door handles at 30 pounds each. Walking into the hall now. Paint the ceiling for 200 pounds. Back in the kitchen. Seal the worktop for 60 pound."],
    ["moving on", "in the kitchen fit four new door handles at thirty pounds each moving on to the hall skim the ceiling for two hundred pounds back into the kitchen seal the worktop for sixty pounds"],
  ] as const)("keeps three rows in the right rooms with their prices (%s)", async (_name, text) => {
    for (const { lines } of await read(text)) {
      expect(lines.map(line => [line.room, line.price])).toEqual([["Kitchen", 3000], ["Hall", 20000], ["Kitchen", 6000]]);
      expect(lines.every(line => !/\b(?:now|back|moving)\b|\n/iu.test(line.description))).toBe(true);
    }
  });

  it("reads the recogniser's \"whole\" after a room change as the hall, and says so", async () => {
    const text = "kitchen fit for new door handles at thirty pounds each now the whole skim the ceiling for two hundred pounds back in the kitchen seal the workshop for sixty pounds";
    for (const { lines, questions } of await read(text)) {
      expect(lines.map(line => [line.room, line.price])).toEqual([["Kitchen", 3000], ["Hall", 20000], ["Kitchen", 6000]]);
      expect(questions.some(question => /read as the hall/u.test(question))).toBe(true);
      // "for new door handles … each": the count was not heard, so it is asked, never guessed.
      expect(questions.some(question => /^Confirm how many/u.test(question))).toBe(true);
    }
  });

  it("reads the Mac's offline recogniser run of #1179's recording (\"walking into the whole\", \"fell\" for \"for\")", async () => {
    const text = "in the kitchen now fit for door handles and thirty pounds each walking into the whole now paint the ceiling fell two hundred pounds back in the kitchen seal the workshop for sixty pounds";
    for (const { lines, questions } of await read(text)) {
      expect(lines.map(line => [line.room, line.price])).toEqual([["Kitchen", 3000], ["Hall", 20000], ["Kitchen", 6000]]);
      expect(questions.some(question => /read as the hall/u.test(question))).toBe(true);
      expect(questions.some(question => /^Confirm how many/u.test(question))).toBe(true);
    }
  });

  it.each([
    "now the whole job comes to five hundred pounds",
    "paint the hall walls for three hundred pounds then the kitchen ceiling for two hundred pounds",
  ])("leaves other uses of the words alone: %s", async text => {
    for (const { lines, questions } of await read(text)) {
      expect(questions.some(question => /read as the hall/u.test(question))).toBe(false);
      expect(lines.every(line => !/\n/u.test(line.description))).toBe(true);
    }
  });
  it("prices a singular \"pound\" only at the end of a price, never as a size (\"a 25 pound bag\")", async () => {
    for (const { lines } of await read("Paint the fence for 60 pound. Buy a 25 pound bag of cement and fit the gate for 40 pounds.")) {
      expect(lines.map(line => line.price)).toEqual([6000, null, 4000]);
    }
  });
  it("cites the recogniser's \"whole\" as inferred, never as an extracted \"Hall\" (desktop review P2)", () => {
    const text = "kitchen fit for new door handles at thirty pounds each now the whole skim the ceiling for two hundred pounds back in the kitchen seal the workshop for sixty pounds";
    const hall = readSpokenJob(sourceId, text).areas.find(area => area.name.value === "Hall")!;
    expect(hall.name.provenance).toEqual({ kind: "inferred", note: `Heard “whole” at characters ${text.indexOf("whole")}-${text.indexOf("whole") + 5}; read as the hall` });
    for (const area of readSpokenJob(sourceId, text).areas) {
      if (area.name.provenance.kind === "extracted") {
        const { start, end } = area.name.provenance.span;
        expect(text.slice(start, end).toLowerCase()).toBe(area.name.value.toLowerCase());
      }
    }
  });

  it("never keeps a price on work the next sentence excludes (desktop review P1)", async () => {
    for (const text of ["Put £112 on hanging the mirror. The mirror is not included.", "Put £112 on hanging the mirror. The mirror is out of scope."]) {
      for (const { lines } of await read(text)) expect(lines.every(line => line.price === null)).toBe(true);
    }
  });

  it("keeps work said after a background remark in the same sentence (desktop review P1)", async () => {
    for (const { lines } of await read("Paint the door. The boiler stays put, but replace the tap. Fit the window.")) {
      expect(lines.map(line => line.description)).toEqual(expect.arrayContaining(["Paint the door", "replace the tap", "Fit the window"]));
    }
    for (const text of ["Paint the door. The boiler stays put, but the tap needs replacing. Fit the window.",
      "Paint the door. The tap needs replacing but the boiler stays put. Fit the window."]) {
      for (const { lines } of await read(text)) expect(lines.some(line => /The tap needs replacing|the tap needs replacing/u.test(line.description))).toBe(true);
    }
  });
  it("leaves a \"for £X\" price open when a later sentence takes that work out of the job, and asks", async () => {
    for (const said of ["The mirror is not included.", "The mirror is out of scope.", "The mirror's being done separately.", "The mirror isn't included.", "The mirror won't be included.", "Mirror not included.", "The mirror and the shelf are not included.", "The mirror in the hall is not included."]) {
      for (const { lines, questions } of await read(`Hang the mirror for £112. ${said}`)) {
        expect(lines[0]).toMatchObject({ description: "Hang the mirror", price: null });
        expect(questions.some(question => /is in the job before pricing it/u.test(question))).toBe(true);
      }
    }
    for (const { lines } of await read("Hang the mirror for £112 and paint the wall for £200. The mirror's being done by others.")) {
      expect(lines.slice(0, 2).map(line => line.price)).toEqual([null, 20000]);
    }
    // Only the excluded object withdraws a price; a shared modifier ("front", "kitchen") does not (desktop review round 3 P2).
    for (const [text, prices] of [["Paint the front door for £160. Fit the front window for £90. The front gate is not included.", [16000, 9000]],
      ["Paint the kitchen walls £300. The kitchen units are not included.", [30000]]] as const) {
      for (const { lines } of await read(text)) expect(lines.slice(0, prices.length).map(line => line.price)).toEqual(prices);
    }
  });

  it("keeps a dictated price when a site note only mentions the same words", async () => {
    for (const [text, work, price] of [["Put £300 on fitting the kitchen sink. The kitchen is at the back.", "fitting the kitchen sink", 30000],
      ["Put £112 on hanging the mirror. The mirror is heavy.", "hanging the mirror", 11200]] as const) {
      for (const { lines } of await read(text)) expect(lines).toEqual([expect.objectContaining({ description: work, price })]);
    }
  });
});
