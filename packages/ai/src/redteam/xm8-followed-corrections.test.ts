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
    // Round 2 P3-9: time a proposal whose prices are still set, so the timed pass really matches and opens them.
    const parsed = parseCaptureFixture(sourceId, text);
    const extracted = (start: number, end: number) => ({ kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start, end } });
    const lines = [...text.matchAll(/Fit the tap (£60)/gu)].map(found => ({ ...parsed.lines[0]!,
      description: { value: "Fit the tap", provenance: extracted(found.index!, found.index! + 11) },
      quantity: { value: "1", provenance: { kind: "defaulted" as const, note: "test" } },
      unitPricePence: { value: 6000, provenance: extracted(found.index! + 12, found.index! + 15) } }));
    const proposal = { ...parsed, lines, questions: [] };
    openChangedPriceProposal(text, proposal);
    const began = performance.now();
    const opened = openChangedPriceProposal(text, proposal);
    expect(performance.now() - began).toBeLessThan(250);
    expect(opened.lines.filter(line => line.unitPricePence.value === null)).toHaveLength(550);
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
    expect(capture.questions.some(item => /“£300”/u.test(item.question.value))).toBe(true);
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

describe("XM-8 Codex round 2", () => {
  it("P1-1: an unsure count stays open when the rate is also corrected", () => {
    const text = "Tile the floor, 12 square metres at £40 per square metre. More like £45.";
    const unsure = [{ start: text.indexOf("12"), end: text.indexOf("12") + 2 }];
    for (const lines of [parseCaptureFixture(sourceId, text, { unsure }).lines, readSpokenJob(sourceId, text, { unsure }).lines]) {
      const floor = lines.find(line => /tile the floor/iu.test(line.description.value))!;
      expect(floor.quantity.value).toBeNull(); expect(floor.unitPricePence.value).toBeNull();
    }
  });

  it.each([
    ["P1-2", "Fit the door £100. Hmm more like £120. Paint the gate £60."],
    ["P1-3", "Fit the door £100 plus VAT. More like £120. Paint the gate £60."],
  ])("%s: %s opens both door figures", async (_, text) => {
    const got = await prices(text);
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
  });

  it("P1-4: a price said again is not a second charge", async () => {
    // Round 5 narrowing: both prices around the confirmation are asked; neither is counted twice.
    const got = await prices("Fit the door £100. Yeah, £100. Paint the gate £60.");
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
    // "Sixty, right" read into its own row keeps one £60 too.
    const again = await prices("Fit the tap, sixty pounds. Sixty, right. Then the shelves, forty pounds.");
    expect(again.reader.filter(value => value === 6000)).toHaveLength(1);
    expect(again.reader).toContain(4000);
  });

  it("P1-5: digits with pence after them read to the pence", async () => {
    const got = await prices("Fit the tap £160. That's more like 160 pounds and 50p. Paint the gate £60.");
    expect(got.capture).toEqual([null, 6000]); expect(got.reader).toEqual([null, 6000]);
  });

  it("P2-6: the bare-amount question about a price now opened is not asked", async () => {
    const text = "Fit the vanity unit, six hundred. Not sure. Paint the gate £600.";
    const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
    expect([...capture.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)].filter(value => /with no pounds/u.test(value))).toEqual([]);
    expect(capture.lines.map(line => line.unitPricePence.value)).toContain(60000);
  });

  it("P2-7: a room price questioned straight after it is not offered", () => {
    const reader = readSpokenJob(sourceId, "Bathroom. Tile the floor. Bathroom all in £500. Not sure about that price.");
    expect(reader.areaPrices).toEqual([]);
    expect(reader.questions.some(item => asked.test(item.text) && item.text.includes("£500"))).toBe(true);
  });

  it("P2-8 (round 5 narrowing): uncertainty after a price asks about it", async () => {
    // Round 5 narrowing: any doubt said straight after a price asks about it (an accepted over-ask).
    const got = await prices("Hang the door £120. Not sure when the tenant can let us in. Paint the gate £60.");
    for (const values of [got.capture, got.reader]) { expect(values[0]).toBeNull(); expect(values.filter(value => value !== null)).toEqual([6000]); }
  });
});

describe("XM-8 Codex round 3", () => {
  it("P1-1: a correction after an unsure figure is opened too, never kept as more work", () => {
    const text = "Fit the door £100. More like £120. Paint the gate £60.";
    const unsure = [{ start: text.indexOf("£100"), end: text.indexOf("£100") + 4 }];
    for (const lines of [parseCaptureFixture(sourceId, text, { unsure }).lines, readSpokenJob(sourceId, text, { unsure }).lines])
      expect(lines.map(line => line.unitPricePence.value)).toEqual([null, null, 6000]);
  });
  it.each(["Erm more like £120", "Um, more like £120", "Er more like £120"])("P1-2: %s is the change, not more work", async said => {
    const got = await prices(`Fit the door £100. ${said}. Paint the gate £60.`);
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
  });
  it("P1-3: a price confirmed with \"Yes, £100\" is not counted twice", async () => {
    const got = await prices("Fit the door £100. Yes, £100. Paint the gate £60.");
    const sum = (values: (number | null)[]) => values.reduce<number>((all, value) => all + (value ?? 0), 0);
    // Round 5 narrowing: both are asked, so nothing is counted twice and the gate keeps its price.
    expect(sum(got.capture)).toBe(6000); expect(sum(got.reader)).toBe(6000);
  });
  it("P1-4: a single-digit correction with its money word is read; a count is not", async () => {
    const got = await prices("Fit the latch £10. More like eight pounds. Paint the gate £60.");
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
  });
  it("P1-5: opening one row never drops another row's bare-amount question", async () => {
    const text = "Bathroom. Fit the vanity unit, six hundred. Ensuite. Fit the vanity unit £600. Not sure.";
    const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
    expect(capture.questions.some(item => /^You said “six hundred” with no pounds/u.test(item.question.value))).toBe(true);
    expect(reader.questions.some(item => /^You said “six hundred” with no pounds/u.test(item.text))).toBe(true);
  });
  it("P1-6: a room or whole-job price questioned after its total words is not offered", () => {
    expect(readSpokenJob(sourceId, "In bedroom two paint the walls. Bedroom two £500 all in. Not sure about that price.").areaPrices).toEqual([]);
    expect(readSpokenJob(sourceId, "900 pounds for the whole job. Not sure about that price.").wholeJobPrice).toBeNull();
  });
  it("P2-7: a \";\" after the correction in a spoken note doesn't turn the check off", async () => {
    const got = await prices("Fit the door £100. More like £120; Paint the gate £60.");
    expect(got.capture).toEqual([null, null, 6000]); expect(got.reader).toEqual([null, null, 6000]);
  });
  it("P2-8 (round 5 narrowing): not being sure when something is delivered asks about the price", async () => {
    const got = await prices("Hang the door £120. Not sure when it will be delivered.");
    expect(got.capture[0]).toBeNull(); expect(got.reader[0]).toBeNull();
    expect((await prices("Fit the door £100. Not sure if it's right.")).capture[0]).toBeNull();
  });
  it("P2-9: the VAT check about an opened price no longer says it is kept", async () => {
    const text = "Fit the door £100 plus VAT. More like £120.";
    const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
    const vat = [...capture.questions.map(item => item.question.value), ...reader.questions.map(item => item.text)].filter(value => value.startsWith("Confirm VAT"));
    expect(vat.length).toBeGreaterThan(0);
    for (const value of vat) expect(value).toMatch(/That price is left open for you to set; VAT is not added or taken off\.$/u);
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
  });
});

describe("XM-8 Codex round 4", () => {
  it.each(["I'm not sure about that price", "Let me check the price", "Instead, £120", "Yes, £120 instead"])("P1-1/P1-2: \"%s\" after the door leaves only the gate priced", async said => {
    const got = await prices(`Fit the door £100. ${said}. Paint the gate £60.`);
    const kept = (values: (number | null)[]) => values.filter(value => value !== null);
    expect(kept(got.capture)).toEqual([6000]); expect(kept(got.reader)).toEqual([6000]);
  });
  it("P1-3: a correction to a whole-job total is never more work", async () => {
    const got = await prices("Fit the door £100. Paint the gate £60. £160 for the whole job. More like £180.");
    const sum = (values: (number | null)[]) => values.reduce<number>((all, value) => all + (value ?? 0), 0);
    expect(sum(got.capture)).toBe(16000); expect(sum(got.reader)).toBe(16000);
  });
  it("P2-4: the VAT note for £1000 is not rewritten because £100 opened", async () => {
    const text = "Fit the door £100 plus VAT. More like £120. Paint the gate £1000 plus VAT.";
    const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
    for (const values of [capture.questions.map(item => item.question.value), reader.questions.map(item => item.text)]) {
      expect(values.find(value => value.includes("£1000 plus VAT”"))).toMatch(/The price is kept as said; VAT is not added or taken off\.$/u);
      expect(values.find(value => value.includes("£100 plus VAT”"))).toMatch(/That price is left open for you to set/u);
    }
  });
  it("P2-5: the \"kept for the whole line\" check goes when that row's price opens", async () => {
    const text = "Fit three doors for £300. More like £320.";
    const capture = await extractCaptureFixture(sourceId, text, "xm8"), reader = readSpokenJob(sourceId, text);
    expect(capture.questions.some(item => /^Check “Fit three doors/u.test(item.question.value))).toBe(false);
    expect(reader.questions.some(item => /^Check “Fit three doors/u.test(item.text))).toBe(false);
  });
  it("P2-6 (round 5 narrowing): any \"not sure\" after a price opens it", async () => {
    expect((await prices("Hang the door £120. Not sure when that will be delivered.")).capture[0]).toBeNull();
    expect((await prices("Hang the door £120. Not sure when that will be delivered.")).reader[0]).toBeNull();
    expect((await prices("Fit the door £100. Not sure about that.")).capture[0]).toBeNull();
  });
});

describe("XM-8 Codex round 5 (narrowed: a correction or doubt cue opens every price in its sentence and the one before)", () => {
  it.each([
    ["P1-1", "Fit the door £100. Paint the gate £60. 160 pounds for the whole job. More like £180."],
    ["P1-2", "Fit the door £100. Yes, £120. Paint the gate £60."],
    ["P1-3", "Fit the door £100. Dave: More like £120. Paint the gate £60."],
  ])("%s: %s never keeps both prices", async (_, text) => {
    const got = await prices(text);
    for (const values of [got.capture, got.reader]) {
      expect(values, text).not.toContain(12000); expect(values, text).not.toContain(18000);
      expect(values.filter(value => value === 10000).length + values.filter(value => value === 12000).length, text).toBeLessThanOrEqual(1);
    }
  });
  it.each(["Fit the door £100. I am not sure about that price. Paint the gate £60.", "Fit the door £100. Not sure that's right. Paint the gate £60."])(
    "P1-4: %s opens the door and keeps the gate", async text => {
      const got = await prices(text);
      // The doubt sentence may be read as an unpriced row of its own.
      for (const values of [got.capture, got.reader]) { expect(values[0], text).toBeNull(); expect(values.filter(value => value !== null), text).toEqual([6000]); }
    });
  it("P2-7: a repeated room total followed by doubt is not offered", () => {
    const reader = readSpokenJob(sourceId, "Bathroom. Tile the floor. Bathroom all in £500. Bathroom all in £500. Not sure about that price.");
    expect(reader.areaPrices).toEqual([]);
  });
  it("a work instruction with \"make it\" is not a correction", async () => {
    const got = await prices("Paint the walls £400. Make it watertight for £250.");
    expect(got.capture).toEqual([40000, 25000]); expect(got.reader).toEqual([40000, 25000]);
  });
});
