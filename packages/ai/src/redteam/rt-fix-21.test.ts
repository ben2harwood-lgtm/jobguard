import { describe, expect, it } from "vitest";
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { extractCaptureFixture } from "../capture.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// RT-FIX-21 (V2 spoken-quote hardening for the voice demo). Each case failed before its fix.
const capture = (text: string) => parseCaptureFixture("s", text);
const lineTotalPence = (line: { quantity: string | null; unitPricePence: number | null }) => line.quantity === null || line.unitPricePence === null ? null
  : calculateNetLine(parseQuantity(line.quantity), money(line.unitPricePence)).pence;
const rows = (text: string) => capture(text).lines.map(line => ({ description: line.description.value, quantity: line.quantity.value, price: line.unitPricePence.value,
  total: lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) }));
const room = (text: string) => { const r = readSpokenJob("s", text); return r.lines.map(line => r.areas.find(area => area.key === line.areaKey)?.name.value); };

describe("RT-FIX-21 item 11 (P0, widened): a room sentence then one priced work sentence", () => {
  it.each([
    ["Kitchen. Fit six new doors, 120 pounds each.", "Kitchen", 72000],
    ["Kitchen. Remove the old units, 400 pounds.", "Kitchen", 40000],
    ["Kitchen. Fit a new worktop for 600 quid.", "Kitchen", 60000],
    ["Bathroom. Tile the floor, 12 square metres at 60 pounds a metre.", "Bathroom", 72000],
    ["Kitchen. Fit six doors at fifty pounds each.", "Kitchen", 30000],
  ] as const)("%s gives one priced row in its room", (text, name, total) => {
    const lines = rows(text);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.total).toBe(total);
    expect(lines[0]!.description).not.toMatch(/^Kitchen|^Bathroom|\d|pounds|quid/u);
    expect(room(text)).toEqual([name]);
  });
});

describe("RT-FIX-21 item 13: take out / take down are work, never timing", () => {
  const kitchen = "Kitchen. Take out the old units, 400 pounds. Fit two new sockets at 85 pounds each. Bathroom. Tile the floor, 200 pounds. Hallway. Paint the walls.";
  it("pins the kitchen, bathroom and hallway transcript", () => {
    expect(rows(kitchen).map(row => [row.description, row.quantity, row.price])).toEqual([
      ["Take out the old units", "1", 40000], ["Fit two new sockets", "2", 8500], ["Tile the floor", "1", 20000], ["Paint the walls", "1", null]]);
    expect(room(kitchen)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Hallway"]);
  });
  it("pins take down the old fence: three rows, £550", () => {
    const fence = "Take down the old fence for 400 pounds. Fit new posts for 100 pounds. Paint the gate for 50 pounds.";
    const lines = rows(fence);
    expect(lines.map(row => row.description)).toEqual(["Take down the old fence", "Fit new posts", "Paint the gate"]);
    expect(lines.reduce((sum, row) => sum + (row.total ?? 0), 0)).toBe(55000);
  });
});

describe("RT-FIX-21 item 13 (recogniser variants): past-tense verbs are work", () => {
  const firsts = ["remove the old kitchen", "removed the old kitchen"], thirds = ["tile the bathroom floor", "tiled the bathroom floor", "tile the bathroom fly"];
  it.each(firsts.flatMap(first => thirds.map(third => [first, third] as const)))("SPOKEN-QUOTE-REAL accepted variant: %s / %s", (first, third) => {
    const text = `${first} for four hundred pounds fit six new doors and ${third} for two hundred pounds`;
    const lines = rows(text);
    expect(lines.map(row => [row.description, row.price])).toEqual([[first, 40000], ["fit six new doors", null], [third, 20000]]);
    expect(capture(text).title.value).not.toMatch(/kitchen/iu);
  });
});

describe("RT-FIX-21 hosted speech: chatty punctuated sentences with pound signs", () => {
  const chatty = "Right, so in the kitchen we're fitting a new worktop, that's £600, and three new sockets at £85 each. In the bathroom, tile the floor for £200 and fit a new basin for £150. Then paint the hallway walls for £300.";
  it("gives five priced rows in their rooms, £1,505 in total", () => {
    const lines = rows(chatty);
    expect(lines.map(row => row.total)).toEqual([60000, 25500, 20000, 15000, 30000]);
    expect(lines.reduce((sum, row) => sum + (row.total ?? 0), 0)).toBe(150500);
    expect(lines.map(row => row.description)).toEqual([expect.stringMatching(/worktop$/u), expect.stringMatching(/sockets$/u), "tile the floor", "fit a new basin", "paint the hallway walls"]);
    for (const row of lines) expect(row.description).not.toMatch(/^(?:right|so|and|then|in the|we're)\b|£|that's|,$/iu);
    expect(room(chatty)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Bathroom", "Hallway"]);
  });
});

describe("RT-FIX-21 unpunctuated speech: the next room word starts a new room", () => {
  const runOn = "kitchen fit a new worktop for six hundred pounds fit three new sockets at eighty five pounds each bathroom tile the floor for two hundred pounds fit a new basin for one hundred and fifty pounds hallway paint the walls for three hundred pounds";
  it("gives five priced rows, no room word stuck to a row, and a real title", () => {
    const lines = rows(runOn);
    expect(lines.map(row => row.description)).toEqual(["fit a new worktop", "fit three new sockets", "tile the floor", "fit a new basin", "paint the walls"]);
    expect(lines.map(row => row.total)).toEqual([60000, 25500, 20000, 15000, 30000]);
    expect(room(runOn)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Bathroom", "Hallway"]);
    expect(capture(runOn).title.value).not.toBe("Work described in your words");
    expect(capture(runOn).title.value).toMatch(/kitchen/iu);
  });
});

describe("RT-FIX-21 P1-1 (desktop review 7280983085): a spoken price correction is never charged twice", () => {
  it.each([
    "Paint the walls for £500. No, make that £600.",
    "Paint the walls for £500. No, make that £600",
    "Paint the walls for £500, no, make that £600.",
    "paint the walls for five hundred pounds no make that six hundred pounds",
  ])("the capture endpoint's proposal leaves the disputed price open and adds no second item: %s", async text => {
    // extractCaptureFixture is the proposal CaptureApplication.capture persists (apps/api capture.application.ts).
    const proposal = await extractCaptureFixture("s", text, "rt-fix-21-p1-1");
    expect(proposal.lines).toHaveLength(1);
    expect(proposal.lines[0]!.unitPricePence.value).toBeNull();
    expect(proposal.lines.some(line => /make that/iu.test(line.description.value) && line !== proposal.lines[0])).toBe(false);
    const asked = proposal.questions.map(question => question.question.value).join("\n");
    expect(asked).toMatch(/correction/iu);
    for (const line of readSpokenJob("s", text).lines) expect(line.unitPricePence.value).toBeNull();
  });
});

describe("RT-FIX-21 chatty hosted speech with -ing work verbs", () => {
  const text = "In the kitchen, we're taking out the old units for £400 and fitting a new worktop for £600. In the bathroom, we're tiling the floor, that's £200. And the hallway just needs painting, £300.";
  it("gives four priced rows in their rooms, £1,500 in all", () => {
    expect(rows(text)).toEqual([
      { description: "taking out the old units", quantity: "1", price: 40000, total: 40000 },
      { description: "fitting a new worktop", quantity: "1", price: 60000, total: 60000 },
      { description: "tiling the floor", quantity: "1", price: 20000, total: 20000 },
      { description: "the hallway just needs painting", quantity: "1", price: 30000, total: 30000 },
    ]);
    expect(room(text)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Hallway"]);
    expect(capture(text).title.value).toBe("Work described in your words");
    expect(readSpokenJob("s", text).lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
      ["taking out the old units", 40000], ["fitting a new worktop", 60000], ["tiling the floor", 20000], ["the hallway just needs painting", 30000]]);
  });
  it("keeps \"we're not …\" a withdrawal, never work", () => {
    expect(capture("We're not tiling the floor. Paint the hall £300.").lines.some(line => line.unitPricePence.value === 30000 && /tiling/iu.test(line.description.value))).toBe(false);
    expect(readSpokenJob("s", "We're not tiling the floor. Paint the hall £300.").lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Paint the hall", 30000]]);
  });
});

describe("RT-FIX-21 multi-line m², per-door, slash and linear rates", () => {
  it.each([
    "Kitchen. Fit a new worktop for £600. Bathroom. Tile the floor, 12 square metres at 60 pounds a metre. Hallway. Paint the walls for £300.",
    "Fit a new worktop for £600.\nTile the floor, 12 square metres at 60 pounds a metre.\nPaint the walls for £300.",
  ])("12 m² at £60 a metre is £720 among other rows: %s", text => {
    expect(rows(text).map(row => row.total)).toEqual([60000, 72000, 30000]);
    expect(readSpokenJob("s", text).lines.map(line => [line.quantity.value, line.unitPricePence.value])).toEqual([[null, 60000], ["12", 6000], [null, 30000]]);
  });
  it("fifty pounds per door is £300 for six doors, with other rows", () => {
    expect(rows("Kitchen. Fit six doors at fifty pounds per door. Paint the walls for £300.").map(row => row.total)).toEqual([30000, 30000]);
  });
  it.each(["Tile 20 m² at £50/m².", "Tile the floor, 20 m2 at £50/m2. Paint the walls £300.", "Fit six doors at £50/door."])(
    "P1-3: a slash rate is never the price of the whole line; it stays open: %s", text => {
      const first = (lines: { unitPricePence: { value: number | null } }[]) => lines[0]!.unitPricePence.value;
      expect(first(capture(text).lines)).toBeNull();
      expect(first(readSpokenJob("s", text).lines)).toBeNull();
    });
  it("a square-metre measure at a linear-metre rate stays open in both readers", () => {
    const text = "Lay 30 square metres at 25 a linear metre.";
    expect(capture(text).lines.every(line => line.unitPricePence.value === null)).toBe(true);
    const job = readSpokenJob("s", text);
    expect(job.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(job.questions.map(q => q.text).join(" ")).toMatch(/Confirm the rate/u);
  });
});

describe("RT-FIX-21 items 3 and 17: euro and supply and fit", () => {
  it.each(["Fit a new boiler for €500.", "Fit a new boiler for 500 euros."])("a euro price is never offered as pounds: %s", text => {
    expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
  });
  it("Bathroom. New suite supply and fit for 3,600 pounds. is one row in the bathroom", () => {
    const text = "Bathroom. New suite supply and fit for 3,600 pounds.";
    expect(rows(text)).toEqual([{ description: "New suite supply and fit", quantity: "1", price: 360000, total: 360000 }]);
    expect(room(text)).toEqual(["Bathroom"]);
  });
  it("\"In the kitchen, …\" opens the room and is never the title", () => {
    const text = "In the kitchen, supply and fit new units for 4,000 pounds.";
    expect(rows(text)).toEqual([{ description: "supply and fit new units", quantity: "1", price: 400000, total: 400000 }]);
    expect(capture(text).title.value).not.toMatch(/kitchen/iu);
    expect(room(text)).toEqual(["Kitchen"]);
  });
});

describe("RT-FIX-21 pre-review and desktop review 7282058581: inc VAT, slash counts, square rate on a linear measure", () => {
  const totalSaved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-vat")).lines
    .reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  it.each(["Fit ten doors at fifty pounds per door inc VAT.", "Fit six doors at fifty pounds per door including VAT.", "Paint the walls for £300 inc VAT."])(
    "P1-2: a price said inc VAT stays open in both readers and the saved proposal prices nothing: %s", async text => {
      expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(capture(text).questions.map(q => q.question.value).join(" ")).toMatch(/including VAT\. Confirm the price before VAT\./u);
      expect(await totalSaved(text)).toBe(0);
    });
  it("P1-2: plus VAT keeps the net figure and asks about VAT, as before", () => {
    expect(capture("Paint the walls for £300 plus VAT.").lines.map(line => line.unitPricePence.value)).toEqual([30000]);
  });
  it.each(["Hang 6 doors at £50/door.", "Hang 6 doors at £50 / door.", "Kitchen. Hang 6 doors at £50/door. Paint the walls £300."])(
    "a slash rate for a counted thing is never one item at £50; it stays open with a question: %s", text => {
      for (const lines of [capture(text).lines, readSpokenJob("s", text).lines]) expect(lines[0]!.unitPricePence.value).toBeNull();
      expect(capture(text).questions.map(q => q.question.value).join(" ")).toMatch(/Confirm price: Hang 6 doors at £50 ?\/ ?door/u);
    });
  it.each(["Skirting 10 metres at £25 per square metre.", "Fit skirting, 10 metres at £25 per square metre."])(
    "a linear measure at a square-metre rate stays open in both readers: %s", text => {
      expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
    });
});

describe("RT-FIX-21 demo variant: kitchen first, that'll be, we need to, wants painting, call it", () => {
  const text = "So we've got the kitchen first. We need to take out the old units, that'll be £400. Then we're fitting a new worktop for £600. In the bathroom we need to tile the floor, £200. And the hallway wants painting, call it £300.";
  it("keeps each price on its own work, in its room, with the default title", () => {
    expect(rows(text).map(row => [row.description, row.price])).toEqual([
      ["take out the old units", 40000], ["fitting a new worktop", 60000], ["tile the floor", 20000], ["the hallway wants painting, call it £300", null]]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([40000, 60000, 20000, null]);
    expect(room(text)).toEqual(["Kitchen", "Kitchen", "Bathroom", "Hallway"]);
    expect(capture(text).title.value).toBe("Work described in your words");
  });
  it("\"call it £300\" is a hedged price for the hallway: asked about, never a correction of the bathroom floor", () => {
    const asked = capture(text).questions.map(q => q.question.value);
    expect(asked).toContain("Confirm price: the hallway wants painting, call it £300");
    expect(asked.some(q => /correction/iu.test(q))).toBe(false);
  });
  it("\"call it\" after an earlier price in the same sentence stays a correction (price open)", () => {
    expect(capture("Paint the hallway for £250, call it £300.").lines.map(line => line.unitPricePence.value)).toEqual([null]);
  });
});
