import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { savedQuote, type StressCase } from "./saved.js";

// SQ-ST-06: every app_wrong case of the 7 Dec stress family f8 (spoken numbers misheard or split), checked in with
// its transcript and answer. A said amount is never cut at its own "and" ("a hundred an' sixty quid" is £160, not
// £60), dialect forms read ("a hunner and twenty quid" is £120), and number words the reader cannot read leave the
// row open ("won forty pounds", "seventty-five pounds"). Figures still wrong on these transcripts belong to the
// packet named on each one (materials or labour halves, each or for all); they may only shrink, never grow.
const cases = JSON.parse(readFileSync(new URL("./sq-st-06-spoken-numbers.v1.json", import.meta.url), "utf8")) as StressCase[];
const sum = (item: StressCase) => item.truth.every(line => line.total_pence !== null)
  ? item.truth.reduce((total, line) => total + line.total_pence!, 0) : null;

describe("SQ-ST-06 spoken numbers (stress family f8)", () => {
  it("keeps all 19 checked-in cases", () => expect(cases).toHaveLength(19));

  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const got = await savedQuote(item.text);
    const said = new Set(item.truth.flatMap(line => [line.total_pence, ...(line.also_ok_pence ?? [])]).filter(pence => pence !== null));
    const later = item.laterWrong.map(wrong => wrong.pence);
    // No saved figure outside the said line totals, except the ones a later packet owns.
    const unsaid = got.lines.map(line => line.total).filter((total): total is number => total !== null && !said.has(total));
    expect(unsaid.filter(total => !later.includes(total)), `${item.id}: saved figures that were never said`).toEqual([]);
    for (const pence of item.neverSaved) expect(got.lines.map(line => line.total), `${item.id}: misread ${pence}`).not.toContain(pence);
    for (const row of item.rows ?? []) {
      const line = got.lines.find(line => line.description.toLowerCase().includes(row.words.toLowerCase()));
      expect(line?.total, `${item.id}: ${row.words}`).toBe(row.pence);
    }
    // A whole-job price is only ever the one said, and only when it is the sum of the said lines.
    if (got.wholeJobPence !== null) expect(got.wholeJobPence).toBe(sum(item));
    if (item.owner === "SQ-ST-06") {
      expect(item.laterWrong).toEqual([]);
      // With every row priced the review shows the total as complete: it must not be short of what was said.
      const known = item.truth.filter(line => line.total_pence !== null).reduce((total, line) => total + line.total_pence!, 0);
      if (got.lines.length && got.lines.every(line => line.total !== null))
        expect(got.lines.reduce((total, line) => total + line.total!, 0)).toBeGreaterThanOrEqual(known);
    }
  });
});

describe("SQ-ST-06 number words", () => {
  const priced = async (text: string) => (await savedQuote(text)).lines.map(line => line.total);
  it.each([
    ["Wire up the garage four hundred and forty pounds.", [44000]],
    ["Fit a new cistern, a hunner and twenty quid.", [12000]],
    ["Tiling the splashback, two hundred an' sixty quid.", [26000]],
    ["Skim the front room, that's three hundred an fifty pounds.", [35000]],
    ["Tile the bathroom, a hunner an' fifty quid.", [15000]],
    ["Hang the paper, a hundred an’ sixty quid. Paint the hall, a hundred pounds.", [16000, 10000]],
    // SQ-ST-09: a count with a bare price asks each or for all, so this number-word case names no count.
    ["Fit the sockets, a hundred and twenty pounds. Then rewire the shed, two hundred and twenty pounds.", [12000, 22000]],
  ] as const)("reads %s", async (text, pence) => expect(await priced(text)).toEqual(pence));

  it.each([
    "Front step tiles, won forty pounds.",
    "Lead flashing round the chimney, four hundred and seventty-five pounds.",
    "Paint the hall a couple of hundred quid.",
    "Paint the hall a couple hundred pounds.",
    // Desktop review #1307 round 4: a dialect join before "a" never drops the larger part.
    "Fit the door for one thousand an' a hunner pounds.",
    "Fit the door for one thousand an’ a hundred pounds.",
    "Fit the door for two thousand an a hunner quid.",
    // SQK-10: "n" and "&" still stay open.
    "Skim the front room, that's three hundred n fifty pounds.",
  ])("leaves %s open", async text => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).toEqual([null]);
    expect(got.questions.length).toBeGreaterThan(0);
  });

  // Pre-review P2: "won't" is not the misheard "won". Since #1260 the trailing words may stand as an open row of
  // their own; the price is still read and no other figure is saved.
  it("reads a price followed by won't", async () => {
    const got = await priced("Fit the door three hundred pounds won't take long");
    expect(got[0]).toBe(30000);
    expect(got.slice(1).every(total => total === null)).toBe(true);
  });

  it("totals a whole job said with an' as the full figure", async () => {
    const got = await savedQuote("Garage door, forty-five quid. That's the lot, comes to a thousand an' forty-five quid all in.");
    expect(got.wholeJobPence).toBe(104500);
  });
});

// Desktop review #1307 P1-1/P1-2, narrowed: a run-together amount ("fourhundred") is not read at all, as on v2/main.
// It never becomes a saved figure, and the builder is always asked about it. Reading it waits for the spoken-number
// grammar shared by both readers (LATER).
describe("SQ-ST-06 glued amounts stay unread", () => {
  it.each([
    "Fit the door, they sent {N} pounds.", "Fit the door £100. Make it {N} pounds.", "Fit the door, about {N} pounds.",
    "Fit the door, between three and {N} pounds.", "Fit the door, deposit of {N} pounds.", "Fit the door £100, not {N} pounds.",
    "Fit the door, call it {N} pounds.", "Fit the doors, {N} pounds each.", "Lay the floor, {N} pounds a metre.", "Fit the door {N} pounds total.",
    "Fit the door {N} pounds plus VAT.", "Fit the door, allow {N} pounds.", "Fit the door, roughly {N} pounds.", "Fit the door {N} pounds, sorry five hundred.",
    "Fit the door {N} pounds, scratch that.", "We're not fitting the door for {N} pounds.", "Paid {N} pounds up front, fit the door £300.",
    "Fit the door, {N} pounds or so.", "Fit the door, {N} pounds minimum.", "Fit the door, up to {N} pounds.", "Fit the door, {N} pounds if they want it.",
    "Fit the door, {N} pounds, they gave us {N} pounds.", "Fit the door, {N} pounds a day.", "Paint the hall for {N} pounds, the whole job comes to {N} pounds.",
  ])("%s", async shape => {
    const text = shape.replaceAll("{N}", "fourhundred"), got = await savedQuote(text);
    // Only a figure said in digits may be saved; "fourhundred" itself never is.
    const digits = [...text.matchAll(/£(\d+)/gu)].map(found => Number(found[1]) * 100);
    for (const line of got.lines) if (line.total !== null) expect(digits, text).toContain(line.total);
    expect(got.wholeJobPence === null || digits.includes(got.wholeJobPence), text).toBe(true);
    expect(got.questions.length, text).toBeGreaterThan(0);
  });
  // Desktop review #1307 round 2: the dialect "a hunner" is read like "a hundred" by the same guards.
  it("reads every shape with a hunner like a hundred", async () => {
    const shapes = ["Fit the door, they sent {N} pounds.", "Fit the door, they've paid {N} pounds.", "Fit the door, they put down {N} pounds.",
      "Fit the door, deposit of {N} pounds.", "Fit the door £100. Make it {N} pounds.", "Fit the door £100, not {N} pounds.", "Fit the door, about {N} pounds."];
    for (const shape of shapes) {
      const spaced = await savedQuote(shape.replaceAll("{N}", "a hundred")), dialect = await savedQuote(shape.replaceAll("{N}", "a hunner"));
      expect(dialect.lines.map(line => line.total), shape).toEqual(spaced.lines.map(line => line.total));
      expect(dialect.questions.length, shape).toBe(spaced.questions.length);
    }
    const sent = await savedQuote("Fit the door, they sent a hunner pounds.");
    expect(sent.lines.map(line => line.total)).toEqual([null]);
    expect(sent.questions.some(question => /already paid, a deposit or up-front/u.test(question))).toBe(true);
  });
  it.each([
    "Fit the door for fourhundred to fivehundred pounds.", "Fit the door for fivehundred to fourhundred pounds.",
    "Fit the door for fourhundred or fivehundred pounds.", "Fit the door for fourhunner to fivehunner pounds.",
    "Fit the door for four hundred to fivehundred pounds.", "Fit the door for fourhundred - fivehundred pounds.",
    // Desktop review #1307 round 3: the trailing end may be dialect or glued, with the currency said only on the first.
    "Fit the door for two hunner pounds or three hunner.", "Fit the door for two hunner pounds to three hunner.",
    "Fit the door for twohundred pounds or threehundred.", "Fit the door for a hunner pounds or a hunner an' fifty.",
    "Fit the door for £200 or three hunner.", "Fit the door for two hunner quid or threehunner.",
  ])("leaves a glued range open: %s", async text => {
    const got = await savedQuote(text);
    expect(got.lines.map(line => line.total)).toEqual([null]);
    expect(got.wholeJobPence).toBeNull();
  });
  it("keeps a payment unpriced and never adds a correction charge", async () => {
    expect((await savedQuote("Fit the door, they sent fourhundred pounds.")).lines.map(line => line.total)).toEqual([null]);
    const corrected = await savedQuote("Fit the door £100. Make it fourhundred pounds.");
    // As on v2/main: no new figure, and the unread "hundred pounds" is asked about (shared grammar, LATER).
    expect(corrected.lines.every(line => line.total === null || line.total === 10000)).toBe(true);
    expect(corrected.questions.some(question => /hundred pounds/u.test(question))).toBe(true);
  });
});
