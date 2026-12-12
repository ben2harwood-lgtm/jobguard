import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { openChangedPriceProposal } from "../followed-corrections.js";

// XM-8 (8 Dec cross-model stress test, SQ-ST-07): a price changed, questioned or cancelled straight after it was said
// was saved as first said. Its price is opened with one question; a price is never set or changed here.
const sourceId = "00000000-0000-4000-8000-000000000001";
const asked = /was changed or questioned straight after it was said/u;
async function prices(text: string) {
  const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
  return { capture: capture.lines.map(line => line.unitPricePence.value), reader: reader.lines.map(line => line.unitPricePence.value),
    asked: [...capture.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)].filter(value => asked.test(value)) };
}

describe("XM-8 a price changed or questioned straight after it is asked, never kept as first said", () => {
  it.each([
    ["Strip the wallpaper, a hundred and sixty pounds. That's more like two hundred. Hmm, not sure. Lining paper on the landing, forty-five pounds.", 16000],
    ["Eight downlights at thirty pounds each. Hang on, was that thirty or thirty five? Let me check my sheet. Anyway the dimmer switch is twelve pounds.", 3000],
    ["Replace the stopcock, one hundred and ten pounds. - That's just the valve, with fitting it's a hundred and sixty. - Yeah fitting included, hundred and sixty. And bleed the radiators, three visits at sixty.", 11000],
    ["Skim the back bedroom, six hundred and forty pounds. Does that go up if we start next week? Yeah a bit, call it seven hundred. Right so seven hundred. And the ceiling? Ceiling's included in that.", 64000],
    ["Replacing the hinge on the larder door, fifteen pounds. Eighteen with the soft close. Soft close, right, eighteen pounds. Then the plinth refit, twenty five pounds.", 1500],
    ["Garage consumer unit, five hundred pounds. Oh, you're not doing the garage now? Okay cancel that. Shed supply, two hundred and sixty pounds.", 50000],
    ["Put down the boiler service forty five pounds... actually scrap that, the landlord's using British Gas. Carbon monoxide alarm fit, thirty pounds.", 4500],
    ["Wall tiles, ten square metres at fifty-five pounds a square metre. No, sixty-five, it's the big format. Sixty-five, right. Tile trim eighteen pounds.", 5500],
    ["Fix the loose roof tile, it's a hundred and ten pounds. Dave: with the ridge pointing, hundred and fifty. Me: yeah hundred and fifty for the pair of jobs", 11000],
  ])("%s", async (text, first) => {
    const got = await prices(text);
    expect(got.capture, text).not.toContain(first);
    expect(got.reader, text).not.toContain(first);
  });

  it.each([
    // The change is about another row, the whole quote, a count or a named thing.
    ["Couple of bits. Hang three doors at £70 a door plus VAT. Fit a curtain pole, £30. Box in the boiler pipes £120. Sorry, doors are £75 a door, not seventy.", null],
    ["Paint the kitchen cabinets, eighteen doors, four hundred and fifty. Do the skirting and architraves, a hundred and thirty quid. Call it five fifty all in.", 13000],
    ["Sash windows in the front room, ease and adjust, two at sixty five pounds each. Actually make that three, the bay's got three. Hall, new front door frame, four hundred and eighty pounds.", 6500],
    ["Sink and tap plumbed in, ninety quid. Nah hang on, make the worktop four hundred and eighty quid, I forgot the upstands.", 9000],
    ["Dash, silicone round the bath, forty pounds. That's it, seventy nine... no, ninety nine quid all in.", 4000],
    ["Kitchen, new cooker circuit, three hundred and twenty pounds. Call it five hundred and fifty for the kitchen.", null],
    ["Hang the door £120, I'll check the hinges when I'm there. Paint the gate £60.", 12000],
    ["Fit the tap, sixty pounds. Sixty, right. Then the shelves, forty pounds.", 6000],
  ])("keeps: %s", async (text, price) => {
    const got = await prices(text);
    // null: the readers already leave that price open for their own reasons; this pass adds nothing.
    if (price !== null) expect(got.reader, text).toContain(price);
    expect(got.asked, text).toHaveLength(0);
  });

  it("leaves written lists joined by \";\" to the written-correction readers", async () => {
    const text = "Kitchen fit units 200 pounds; make that a hundred and twenty; Bedroom two paint walls two hundred pounds";
    expect((await prices(text)).asked).toHaveLength(0);
  });

  it("stays linear on a long run-on note full of changes", () => {
    const text = "Fit the tap £60. Oi, that's more like seventy not sixty, hmm not sure, call it eighty. ".repeat(550);
    const proposal = parseCaptureFixture(sourceId, text);
    openChangedPriceProposal(text, proposal);
    const began = performance.now();
    openChangedPriceProposal(text, proposal);
    expect(performance.now() - began).toBeLessThan(250);
  });
});

describe("XM-8 Codex round 1", () => {
  const both = async (text: string) => ({ capture: await extractCaptureFixture(sourceId, text, "xm8"), reader: readSpokenJob(sourceId, text) });
  it("P1-1: a correction read as its own priced row opens both prices, never charges both", async () => {
    const got = await prices("Fit the door £100. More like £120. Paint the gate £60.");
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
    const unsure = await prices("Fit the door £100. Not sure about that price. Paint the gate £60.");
    expect(unsure.capture).toEqual([null, null, 6000]); expect(unsure.reader).toEqual([null, null, 6000]);
  });

  it("P1-2: a big explicit change still opens the price", async () => {
    const got = await prices("Strip the wallpaper, sixty pounds. That's more like two hundred. Hmm, not sure.");
    expect(got.capture[0]).toBeNull(); expect(got.reader[0]).toBeNull();
  });

  it("P1-3: a missing space or a \";\" elsewhere in the note doesn't turn the check off", async () => {
    for (const text of ["Strip the wallpaper, a hundred and sixty pounds. That's more like two hundred. Hmm, not sure. Lining paper on the landing,forty-five pounds.",
      "Strip the wallpaper, a hundred and sixty pounds. That's more like two hundred. Hmm, not sure. Lining paper on the landing; forty-five pounds."]) {
      const got = await prices(text);
      expect(got.capture, text).not.toContain(16000); expect(got.reader, text).not.toContain(16000);
    }
    // With a missing space the next row's own price is still kept.
    expect((await prices("Strip the wallpaper, a hundred and sixty pounds. That's more like two hundred. Hmm, not sure. Lining paper on the landing,forty-five pounds.")).reader).toContain(4500);
  });

  it("P2-4: a whole-job total checked against the rows as first said is dropped and asked once a row opens", async () => {
    const { capture } = await both("JOB: Kitchen £300 total\nITEM: Fit door | £300 | NOTE: Let me check my sheet");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(capture.wholeJobPrice).toBeUndefined();
    expect(capture.questions.some(item => /whole-job price “£300”/u.test(item.question.value))).toBe(true);
  });

  it("P2-5: a change in pounds and pence is a change, read in exact pence", async () => {
    const got = await prices("Fit the tap £160. That's more like a hundred and sixty pounds and fifty pence. Paint the gate £60.");
    expect(got.capture).toEqual([null, 6000]); expect(got.reader).toEqual([null, 6000]);
    // The same figure said again in pence is not a change.
    expect((await prices("Fit the tap £160.50. Yeah, a hundred and sixty pounds fifty pence. Paint the gate £60.")).asked).toHaveLength(0);
  });

  it("P2-6: \"I'll check with the tenant about access\" leaves the price alone", async () => {
    const got = await prices("Hang the door £120, I'll check with the tenant about access. Paint the gate £60.");
    expect(got.capture).toEqual([12000, 6000]); expect(got.reader).toEqual([12000, 6000]); expect(got.asked).toHaveLength(0);
    expect((await prices("Hang the door £120, I'll check with the supplier on that price. Paint the gate £60.")).reader).toEqual([null, 6000]);
  });

  it("P2-7: the cancelled garage row stays, opened and asked, and the shed keeps its price in both readers", async () => {
    const text = "Garage consumer unit, five hundred pounds. Oh, you're not doing the garage now? Okay cancel that. Shed supply, two hundred and sixty pounds.";
    const { capture, reader } = await both(text);
    for (const lines of [capture.lines, reader.lines]) {
      const garage = lines.find(line => /garage consumer unit/iu.test(line.description.value));
      expect(garage?.unitPricePence.value).toBeNull();
      // The readers split "Shed supply" after "cancel that." (their own row split); its £260 is kept either way.
      expect(lines.filter(line => line.unitPricePence.value === 26000)).toHaveLength(1);
      expect(lines.filter(line => line.unitPricePence.value !== null)).toHaveLength(1);
    }
    expect(capture.questions.filter(item => asked.test(item.question.value) && item.question.value.includes("five hundred pounds"))).toHaveLength(1);
    expect(reader.questions.filter(item => asked.test(item.text) && item.text.includes("five hundred pounds"))).toHaveLength(1);
  });
});
