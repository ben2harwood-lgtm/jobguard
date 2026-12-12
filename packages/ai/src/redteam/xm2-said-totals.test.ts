import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { openSaidTotalProposal } from "../said-total-rows.js";

// XM-2 (8 Dec cross-model stress test, SQ-ST-07): a total said over work priced in the same note was saved as one more
// row, double counting it. Its price is opened with one question; nothing is ever set.
const sourceId = "00000000-0000-4000-8000-000000000001";
const spoken = (text: string) => text.toLowerCase().replace(/[.,;:!?…]+/gu, "").replace(/\s+/gu, " ").trim();
async function prices(text: string) {
  const capture = await extractCaptureFixture(sourceId, text, "xm2"), reader = readSpokenJob(sourceId, text);
  return { capture: capture.lines.map(line => line.unitPricePence.value), reader: reader.lines.map(line => line.unitPricePence.value),
    asked: capture.questions.map(item => item.question.value).filter(value => /a total for the work said with it/u.test(value)) };
}

describe("XM-2 a total over priced work is asked, never saved as its own row", () => {
  it.each([
    ["Skim the back bedroom six hundred and forty pounds. Float and set the front bedroom five hundred and twenty pounds. Both bedrooms together one thousand one hundred and sixty pounds.", 116000],
    ["Fit eight wall units at forty five pounds each and six base units at fifty five pounds each. Total for the kitchen fit is six hundred and ninety pounds.", 69000],
    ["skim the back bedroom, two hundred and sixty pounds. landing ceiling, one hundred and ninety pounds. so is that everything? yeah that's four hundred and fifty pounds for the two", 45000],
    ["Bathroom: shower tray fit 220 pound, tiles shower 14 metre at 38 pound metre, mixer 85 pound. Whole bathroom 837 pound", 83700],
    ["Kitchen at CF10 3AX, total is two thousand six hundred pounds. That's the units fit, nine hundred pounds, tiling, eleven hundred, and the rest is the plumbing, six hundred.", 260000],
  ])("%s", async (text, total) => {
    for (const note of [text, spoken(text)]) {
      const got = await prices(note);
      expect(got.capture, note).not.toContain(total);
      expect(got.reader, note).not.toContain(total);
      if (note === text) expect(got.asked.length, note).toBeGreaterThan(0);
    }
  });

  it.each([
    // "in all" naming the rooms, not summing them; "put … together" is a job.
    ["Paint the five bedroom doors, a hundred pounds. Gloss skirting in all bedrooms, two hundred and twenty pounds.", 22000],
    ["hang three doors at sixty quid a door fit the curtain poles two fifty put the flatpack wardrobe together eighty-five pounds", 8500],
    // "£135 total" closes the row before; a cue several pieces of work earlier is about that work.
    ["main bedroom fit new architrave to all three £135 total build an alcove wardrobe £1250", 125000],
    ["skim the walls four hundred and forty pounds but i'll knock ten percent off if they do both rooms together porch patch repair sixty five pounds", 6500],
  ])("keeps the job's own price: %s", async (text, price) => {
    const got = await prices(text);
    expect(got.capture, text).toContain(price);
    expect(got.asked, text).toHaveLength(0);
  });

  it.each([
    // Round 5 narrowing (coordinator, 12 Dec): any row said with total words in a note with other rows is opened and
    // asked, whatever the figures add up to; the builder says whether it is a total or a separate job.
    ["Full rewire of the three bed semi, new consumer unit and the test certificate included, the whole lot comes to four thousand two hundred pounds. If they want outside lights, that's another hundred and sixty on top.", 420000],
    ["Item one, lay the patio, twenty two square metres, total two thousand six hundred and forty pounds. Item two, skip hire, two hundred and sixty pounds.", 264000],
    ["Kitchen wall tiles, fit only, labour and adhesive together three hundred and ten pounds. Utility floor, somewhere between one eighty and two hundred.", 31000],
    ["Full kitchen, total for labour is four thousand two hundred pounds. Plinth heater install, a hundred and forty five.", 420000],
    ["Whole house exterior, render painting four thousand two hundred pounds. Woodwork, all windows and doors, one thousand six hundred and fifty.", 420000],
    ["Fix tap sixty pounds. Whole bathroom refit two thousand pounds.", 200000],
    ["Tap sixty pounds. Then the whole kitchen ceiling, two hundred and forty pounds.", 24000],
    ["Fix the tap £60. Whole kitchen £8,000.", 800000],
    ["Gutters eighty pounds. Fascias in all, three hundred pounds.", 30000],
    ["Kitchen ceiling £200. Hall and stairs together £550.", 55000],
    ["Boiler service £90. Extractor fan supply and fit, together £150.", 15000],
    ["Bathroom tiles £400. Tiling in all, £800.", 80000],
    ["Socket swap £45. Rewire, all told, £3,200.", 320000],
  ])("opens and asks any total-looking row beside other rows: %s", async (text, price) => {
    const got = await prices(text);
    expect(got.capture, text).not.toContain(price);
    expect(got.reader, text).not.toContain(price);
    // Either reader may already have opened a run-on line for its own reasons; the other asks this question.
    const readerAsks = readSpokenJob(sourceId, text).questions.some(question => /a total for the work said with it/u.test(question.text));
    expect(readerAsks || got.asked.length > 0, text).toBe(true);
  });

  it.each([
    // "together" summing the two rooms priced just before it, and "whole" naming the room already priced.
    ["Hall £250. Stairs £300. Hall and stairs together £550.", 55000],
    ["Bathroom: tray £220, mixer £85. Whole bathroom £305.", 30500],
  ])("asks when the weaker words add up the earlier rows: %s", async (text, total) => {
    const got = await prices(text);
    expect(got.capture, text).not.toContain(total);
    expect(got.reader, text).not.toContain(total);
  });

  it.each([
    // Round 5 narrowing: total words with no other row are the job's own price (the capture reader may still ask for
    // its own reasons, never with the said-total question).
    ["Full rewire of the three bed semi, new consumer unit and the test certificate included, the whole lot comes to four thousand two hundred pounds.", 420000],
    ["Kitchen wall tiles, fit only, labour and adhesive together three hundred and ten pounds.", 31000],
  ])("keeps a lone total-worded row's price: %s", async (text, price) => {
    const got = await prices(text);
    expect(got.reader, text).toEqual([price]);
    expect(got.asked, text).toHaveLength(0);
    expect(readSpokenJob(sourceId, text).questions, text).toHaveLength(0);
  });

  it("a cue said several pieces of work before the price belongs to that work", async () => {
    const text = "Skirting £120 for the hall. All in for the landing ceiling with coving, new light fitting, lining paper, filler, £300.";
    expect((await prices(text)).asked).toHaveLength(0);
  });

  it("stays linear on a long run-on note full of cues", () => {
    // Review P3-8: time a proposal whose prices are still set, so the timed pass really does the matching and opening.
    const text = "skim the wall £40 both rooms together total all in comes to £80 ".repeat(700);
    const parsed = parseCaptureFixture(sourceId, text);
    const extracted = (start: number, end: number) => ({ kind: "extracted" as const, span: { sourceId, sourceVersion: 1 as const, start, end } });
    const lines = [...text.matchAll(/£(\d+)/gu)].map(found => ({ ...parsed.lines[0]!,
      description: { value: "skim the wall", provenance: extracted(found.index!, found.index! + 1) },
      quantity: { value: "1", provenance: { kind: "defaulted" as const, note: "test" } },
      unitPricePence: { value: Number(found[1]) * 100, provenance: extracted(found.index!, found.index! + found[0].length) } }));
    const proposal = { ...parsed, lines, questions: [] };
    openSaidTotalProposal(text, proposal);
    const began = performance.now();
    const opened = openSaidTotalProposal(text, proposal);
    expect(performance.now() - began).toBeLessThan(250);
    expect(opened.lines.filter(line => line.unitPricePence.value === null).length).toBeGreaterThan(600);
  });
});

describe("XM-2 Codex round 1", () => {
  it("P1-1: a total over bare spoken prices (no £ or pounds before it) is not saved again", async () => {
    const text = "Plaster the back bedroom, six hundred and fifty. Plaster the front bedroom, five hundred and ten. Both bedrooms together one thousand one hundred and sixty pounds.";
    const got = await prices(text);
    expect(got.capture).toEqual([65000, 51000, null]); expect(got.reader).toEqual([65000, 51000, null]);
    expect(got.asked).toHaveLength(1);
    // A said total that doesn't add up is still opened over the bare prices before it.
    const off = await prices(text.replace("one thousand one hundred and sixty", "one thousand two hundred"));
    expect(off.capture).toEqual([65000, 51000, null]); expect(off.reader).toEqual([65000, 51000, null]);
  });

  it("P1-2: a comma after \"together\" still reads it as a sum", async () => {
    const text = "Kitchen. Tile the floor, eight hundred and forty pounds. Splashback, two hundred and ten pounds. Conservatory. Tile the floor, one thousand three hundred and twenty pounds. Kitchen and conservatory together, two thousand three hundred and seventy pounds.";
    for (const note of [text, "Hall £250. Stairs £300. Hall and stairs together, £550."]) {
      const got = await prices(note);
      expect(got.capture, note).not.toContain(note === text ? 237000 : 55000);
      expect(got.reader, note).not.toContain(note === text ? 237000 : 55000);
      if (note === text) expect(got.asked, note).toHaveLength(1);
    }
    // Round 5 narrowing: with a comma and no sum it is still asked, never kept.
    expect((await prices("Boiler service £90. Socket swap £45. Extractor fan supply and fit, together, £150.")).reader).not.toContain(15000);
  });

  it("P1-3: rows add up the way the quote does (half-even), never Math.round", async () => {
    // 2.5 × £20.01 = £50.025, which the quote keeps as £50.02; Math.round made it £50.03 and missed the total.
    const got = await prices("Lay 2.5 metres at £20.01 per metre. Fit a door £100. Together £150.02.");
    expect(got.capture).toEqual([2001, 10000, null]); expect(got.reader).toEqual([2001, 10000, null]);
    expect(got.asked).toHaveLength(1);
  });

  it("P2-4: written JOB: / ITEM: prices are never opened by the spoken check", async () => {
    const text = "JOB: Kitchen £300 total\nITEM: Total rewire | £300";
    const capture = await extractCaptureFixture(sourceId, text, "xm2");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
    expect(capture.wholeJobPrice?.pence ?? 30000).toBe(30000);
    expect(readSpokenJob(sourceId, text).lines.map(line => line.unitPricePence.value)).toEqual([30000]);
  });

  it("P2-5 (round 5 narrowing): a recap row is kept, opened and asked, never deleted", async () => {
    const recap = await extractCaptureFixture(sourceId, "Hall £250. Stairs £300. Hall and stairs together £550.", "xm2");
    const reader = readSpokenJob(sourceId, "Hall £250. Stairs £300. Hall and stairs together £550.");
    expect(reader.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Hall", 25000], ["Stairs", 30000], ["Hall and stairs together", null]]);
    expect(reader.questions.every(question => question.lineIndex === undefined || question.lineIndex < reader.lines.length)).toBe(true);
    expect(recap.lines.some(line => line.unitPricePence.value === 55000)).toBe(false);
    const bedrooms = await extractCaptureFixture(sourceId, "Skim the back bedroom £640. Float and set the front bedroom £520. Both bedrooms together £1,160.", "xm2");
    expect(bedrooms.lines.map(line => line.unitPricePence.value)).toEqual([64000, 52000, null]);
    expect(bedrooms.questions.some(item => /a total for the work said with it/u.test(item.question.value))).toBe(true);
    const off = await extractCaptureFixture(sourceId, "Skim the back bedroom £640. Float and set the front bedroom £520. Both bedrooms together £1,200.", "xm2");
    expect(off.lines.map(line => line.unitPricePence.value)).toEqual([64000, 52000, null]);
  });

  it("P2-6: every opened price is its own object", async () => {
    const text = "Skim the back bedroom £640. Float and set the front bedroom £520. Both bedrooms together £1,200. Whole lot comes to £1,300.";
    const first = readSpokenJob(sourceId, text), again = readSpokenJob(sourceId, text);
    const open = first.lines.filter(line => line.unitPricePence.value === null);
    expect(open.length).toBeGreaterThanOrEqual(1);
    open[0]!.unitPricePence.provenance = { kind: "defaulted", note: "Changed by another caller" };
    expect(again.lines.filter(line => line.unitPricePence.value === null).every(line => line.unitPricePence.provenance.kind === "defaulted" && line.unitPricePence.provenance.note === "Said as a total over other work")).toBe(true);
    expect(readSpokenJob(sourceId, text).lines.filter(line => line.unitPricePence.value === null).every(line => "note" in line.unitPricePence.provenance && line.unitPricePence.provenance.note === "Said as a total over other work")).toBe(true);
  });
});

describe("XM-2 Codex round 2", () => {
  const rows = async (text: string) => {
    const capture = await extractCaptureFixture(sourceId, text, "xm2"), reader = readSpokenJob(sourceId, text);
    const of = (lines: readonly { description: { value: string }; unitPricePence: { value: number | null } }[]) => lines.map(line => [line.description.value, line.unitPricePence.value]);
    return { capture: of(capture.lines), reader: of(reader.lines) };
  };
  it("P1-1: a row naming its own work is never dropped because earlier prices happen to add up to it", async () => {
    const got = await rows("Paint the kitchen £200. Paint the bathroom £350. Paint the hall and stairs together £550.");
    for (const lines of [got.capture, got.reader]) expect(lines).toEqual([["Paint the kitchen", 20000], ["Paint the bathroom", 35000], ["Paint the hall and stairs together", null]]);
  });

  it("P1-2: a total naming the rows before it is asked even when it doesn't add up", async () => {
    const got = await prices("Paint the hall £250. Paint the stairs £300. Hall and stairs together £600.");
    expect(got.capture).toEqual([25000, 30000, null]); expect(got.reader).toEqual([25000, 30000, null]);
    expect(got.asked).toHaveLength(1);
  });

  it("P1-3: a subtotal and a later total are each kept, opened and asked", async () => {
    const got = await rows("Fit a door £100. Paint the back bedroom £200. Paint the front bedroom £300. Both bedrooms together £500. Together £600.");
    for (const lines of [got.capture, got.reader]) expect(lines.map(line => line[1])).toEqual([10000, 20000, 30000, null, null]);
  });

  it("P1-4: a total said first and then itemised row by row is asked", async () => {
    const got = await prices("Kitchen at CF10 3AX, total is £2,600. Fit the units £900. Tile the floor £1,100. Fit the sink £600.");
    expect(got.capture).toEqual([null, 90000, 110000, 60000]); expect(got.reader).toEqual([null, 90000, 110000, 60000]);
  });

  it("P2-5 (round 5 narrowing): a total beside a deposit and other work is asked", async () => {
    const got = await prices("Deposit paid £100. Full kitchen, total for labour is £4,200. Plinth heater install, £145.");
    expect(got.capture).not.toContain(420000); expect(got.reader).not.toContain(420000); expect(got.asked).toHaveLength(1);
  });

  it("P2-6: a unit-priced row with no count can't be added up, so the total is asked, never kept or dropped", async () => {
    const got = await rows("Fit handles £10 each. Fit a latch £40. Together £50.");
    for (const lines of [got.capture, got.reader]) expect(lines).toEqual([["Fit handles", 1000], ["Fit a latch", 4000], ["Together", null]]);
  });
});

describe("XM-2 Codex round 3", () => {
  const rows = async (text: string) => {
    const capture = await extractCaptureFixture(sourceId, text, "xm2"), reader = readSpokenJob(sourceId, text);
    const of = (lines: readonly { description: { value: string }; unitPricePence: { value: number | null } }[]) => lines.map(line => [line.description.value, line.unitPricePence.value]);
    return { capture: of(capture.lines), reader: of(reader.lines) };
  };
  it("P1-2: a row of only total words after priced work is asked even when the figures disagree", async () => {
    const got = await rows("Paint the hall £250. Paint the stairs £300. Together £600.");
    for (const lines of [got.capture, got.reader]) expect(lines).toEqual([["Paint the hall", 25000], ["Paint the stairs", 30000], ["Together", null]]);
    expect((await prices("Paint the hall £250. Paint the stairs £300. Together £600.")).asked).toHaveLength(1);
  });

  it("P1-3: a total said first is asked even when its itemised rows disagree", async () => {
    const got = await prices("Kitchen at CF10 3AX, total is £2,600. Fit the units £900. Tile the floor £1,100. Fit the sink £650.");
    expect(got.capture).toEqual([null, 90000, 110000, 65000]); expect(got.reader).toEqual([null, 90000, 110000, 65000]);
    expect(got.asked).toHaveLength(1);
  });

  it("P1-4: a spoken \"Job:\" heading is ordinary speech, so its totals are still read", async () => {
    const got = await rows("Job: Redecoration. Paint the back bedroom £200. Paint the front bedroom £300. Both bedrooms together £500.");
    for (const lines of [got.capture, got.reader]) expect(lines.map(line => line[1])).toEqual([20000, 30000, null]);
  });

  it("P2-5 (round 5 narrowing): a total beside a deposit said after its figure is asked", async () => {
    const got = await prices("£100 deposit. Full kitchen, total for labour is £4,200. Plinth heater install, £145.");
    expect(got.capture).not.toContain(420000); expect(got.reader).not.toContain(420000); expect(got.asked).toHaveLength(1);
  });
});

describe("XM-2 Codex round 4", () => {
  const rows = async (text: string) => {
    const capture = await extractCaptureFixture(sourceId, text, "xm2"), reader = readSpokenJob(sourceId, text);
    const of = (lines: readonly { description: { value: string }; unitPricePence: { value: number | null } }[]) => lines.map(line => [line.description.value, line.unitPricePence.value]);
    return { capture: of(capture.lines), reader: of(reader.lines) };
  };
  it("P1-1: a redo row naming its own work is never dropped", async () => {
    const got = await rows("Paint the kitchen £200. Paint the bathroom £350. Repaint the hall and stairs together £550.");
    for (const lines of [got.capture, got.reader]) expect(lines).toEqual([["Paint the kitchen", 20000], ["Paint the bathroom", 35000], ["Repaint the hall and stairs together", null]]);
  });
  it.each(["£550", "£600"])("P1-2: \"Painting and tiling together %s\" after the painting and tiling is asked", async figure => {
    const got = await prices(`Paint the walls £250. Tile the floor £300. Painting and tiling together ${figure}.`);
    expect(got.capture).toEqual([25000, 30000, null]); expect(got.reader).toEqual([25000, 30000, null]); expect(got.asked).toHaveLength(1);
  });
  it("P1-3: a leading total over rows named by a noun alone is asked", async () => {
    const got = await prices("Kitchen at CF10 3AX, total is £2,600. Fit the units £900. Worktops £1,100. Plumbing £650.");
    expect(got.capture).toEqual([null, 90000, 110000, 65000]); expect(got.reader).toEqual([null, 90000, 110000, 65000]); expect(got.asked).toHaveLength(1);
  });
  it("P1-4: a weaker leading total that the rows after it add up to is asked", async () => {
    const got = await prices("Whole bathroom £750. Fit the bath £450. Fit the basin £300.");
    expect(got.capture).toEqual([null, 45000, 30000]); expect(got.reader).toEqual([null, 45000, 30000]); expect(got.asked).toHaveLength(1);
  });
  it("P1-5: \"All told £600\" after priced work is asked even when it doesn't add up", async () => {
    const got = await prices("Paint the hall £250. Paint the stairs £300. All told £600.");
    expect(got.capture).toEqual([25000, 30000, null]); expect(got.reader).toEqual([25000, 30000, null]); expect(got.asked).toHaveLength(1);
  });
  it("P2-6: an indented ITEM record keeps its price", async () => {
    const capture = await extractCaptureFixture(sourceId, "JOB: Kitchen £300 total\n  ITEM: Total rewire | £300", "xm2");
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
  });
});

describe("XM-2 Codex round 5 (narrowed: a total-looking row is never deleted or kept priced; it is opened and asked)", () => {
  it.each([
    ["Paint the kitchen £200. Paint the bathroom £350. Prepare the hall and stairs together £550.", 55000, [20000, 35000, null]],
    ["Paint the hall £250. Paint the stairs £300. Hall and stairs together for £550.", 55000, [25000, 30000, null]],
    ["Paint the hall £250. Paint the stairs £300. Hall and stairs together for £600.", 60000, [25000, 30000, null]],
    ["Fit the tap £100. Fit the sink £200. Tap and sink together £350.", 35000, [10000, 20000, null]],
    ["Whole bathroom £750. Fit the bath £450. Fit the basin £320.", 75000, [null, 45000, 32000]],
    ["Full kitchen, total for labour is £4,200. Paint the porch £145. Fit the loft hatch £180.", 420000, [null, 14500, 18000]],
  ] as const)("P1/P2-6: %s", async (text, total, want) => {
    const got = await prices(text);
    expect(got.capture, text).toEqual(want); expect(got.reader, text).toEqual(want); expect(got.asked, text).toHaveLength(1);
    // Unpunctuated speech may run rows together (the base readers open those); the total is still never kept.
    const said = await prices(spoken(text));
    expect(said.capture, spoken(text)).not.toContain(total); expect(said.reader, spoken(text)).not.toContain(total);
  });
  it("P2-5: a rate after \"a total of\" a quantity is not a total", async () => {
    for (const text of ["Paint the hall £250. Tile the kitchen floor a total of 12 square metres at £40 per square metre.", "Paint the hall £250. Tile the kitchen floor, a total of 12 square metres, £40 a square metre."]) {
      const got = await prices(text), reader = readSpokenJob(sourceId, text);
      expect(got.reader, text).toContain(4000); expect(got.asked, text).toHaveLength(0);
      expect(reader.questions.some(question => /a total for the work said with it/u.test(question.text)), text).toBe(false);
    }
  });
  it("a reader A question about another row keeps pointing at that row", async () => {
    const reader = readSpokenJob(sourceId, "Paint the hall £250. Paint the stairs £300. Together £550.");
    expect(reader.lines).toHaveLength(3);
    expect(reader.questions.every(question => question.lineIndex === undefined || question.lineIndex < 3)).toBe(true);
    expect(reader.questions.some(question => question.lineIndex === 2 && /a total for the work said with it/u.test(question.text))).toBe(true);
  });
});
