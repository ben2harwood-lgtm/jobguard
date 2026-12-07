import { describe, expect, it } from "vitest";
import { calculateNetLine, money, parseQuantity, toJobRecordProposal } from "@jobguard/core";
import { extractCaptureFixture } from "../capture.js";
import { allPricesGross, grossVat, groupCount, parseCaptureFixture, paymentWords, saysPriceNumber } from "../capture-fixture-parser.js";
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
  const firsts = ["remove the old kitchen", "removed the old kitchen"], seconds = ["fit six new doors", "fit six new board"];
  const thirds = ["tile the bathroom floor", "tiled the bathroom floor", "tile the bathroom fly"];
  it.each(firsts.flatMap(first => seconds.flatMap(second => thirds.map(third => [first, second, third] as const))))("SPOKEN-QUOTE-REAL accepted variant: %s / %s / %s", (first, second, third) => {
    const text = `${first} for four hundred pounds ${second} and ${third} for two hundred pounds`;
    const lines = rows(text);
    expect(lines.map(row => [row.description, row.price])).toEqual([[first, 40000], [second, null], [third, 20000]]);
    // 7289182821: every row's quantity too; the doors row counts 6 with its price open, the £200 stays on the tiling.
    expect(lines.map(row => row.quantity)).toEqual(["1", "6", "1"]);
    expect(lines.map(row => row.total)).toEqual([40000, null, 20000]);
    expect(capture(text).lines[1]!.unit.value).toBe(second.replace(/^fit six /u, ""));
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

describe("RT-FIX-21 repair 1 (desktop review 7289434413) and pins from 7289182821", () => {
  const saved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r1")).lines.map(line => [line.quantity.value, line.unitPricePence.value]);
  it("P1-1: twenty five square metres at £60 a metre is 25 × £60 in the saved proposal; Reader A never reads five", async () => {
    const text = "Tile the floor, twenty five square metres at £60 a metre.";
    expect(await saved(text)).toEqual([["25", 6000]]);
    expect(rows(text).map(row => row.total)).toEqual([150000]);
    const read = readSpokenJob("s", text).lines[0]!;
    expect(read.quantity.value === "25" || read.unitPricePence.value === null).toBe(true);
  });
  it.each(["Tile the floor, a hundred and five square metres at £60 a metre.", "Tile the floor, twenty five point five square metres at £60 a metre."])(
    "P1-1: a measure with more number words than are read stays open: %s", async text => {
      expect((await saved(text)).every(([quantity, pence]) => quantity !== "5" && (pence === null || quantity === null))).toBe(true);
    });
  it("P1-1: twenty one sockets at £85 each never counts one or twenty", async () => {
    const text = "Fit twenty one sockets at £85 each.";
    for (const [quantity] of await saved(text)) expect(quantity === null || quantity === "21").toBe(true);
    const read = readSpokenJob("s", text).lines[0]!;
    expect(read.quantity.value === null || read.quantity.value === "21").toBe(true);
  });
  it("P1-3: work said as not being done is a withdrawal; only the hall counts", async () => {
    const text = "We're not fitting the basin for £150. Paint the hall for £300.";
    expect((await saved(text)).map(([, pence]) => pence)).toEqual([null, 30000]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
  });
  it.each(["Paint the walls for £300 inc. VAT.", "Paint the walls for £300 incl. VAT."])("P1-4: %s keeps VAT with its price, so it stays open", async text => {
    expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
    expect(readSpokenJob("s", text).lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Paint the walls", null]]);
  });
  it("P1-4: a room or whole-job price said including VAT is never offered as a net price", () => {
    for (const text of ["Kitchen all in £600 including VAT. Fit units. Tile floor.", "Fit units. Tile floor. £600 for the whole job including VAT."]) {
      const job = readSpokenJob("s", text);
      expect(job.areaPrices).toEqual([]);
      expect(job.wholeJobPrice).toBeNull();
      expect(job.questions.map(q => q.text).join(" ")).toMatch(/includes VAT; confirm the price before VAT/u);
    }
  });
  it.each(["Fit skirting, 10 metres at £25 per m².", "Fit skirting, 10 metres at £25 per m2.", "Fit 10 metres of skirting at £12/m."])(
    "P1-2 / 7289182821: %s is never priced as one item or across units; it stays open with a question", async text => {
      expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
    });
  it("P2-8: one chatty sentence keeps its price", async () => {
    expect(await saved("We're fitting a new worktop for £600.")).toEqual([["1", 60000]]);
  });
  it("7289182821: In the kitchen. Fit six doors at fifty pounds each. is one Kitchen row, 6 × £50, in both readers", () => {
    const text = "In the kitchen. Fit six doors at fifty pounds each.";
    expect(rows(text).map(row => [row.quantity, row.price, row.total])).toEqual([["6", 5000, 30000]]);
    expect(readSpokenJob("s", text).lines.map(line => [line.quantity.value, line.unitPricePence.value])).toEqual([["6", 5000]]);
    expect(room(text)).toEqual(["Kitchen"]);
  });
  it("P1-7: a long run-on with many room breaks reads in linear time", () => {
    const part = "kitchen fit a new worktop for six hundred pounds bathroom tile the floor for two hundred pounds ";
    const time = (n: number) => { const text = part.repeat(n).trim(), start = performance.now(); capture(text); return performance.now() - start; };
    // 24 repeats stay under the row limit; six times the speech must not take ~36 times as long. The best of five runs
    // at each size, with a 5 ms floor, keeps runner noise out of the ratio (it flaked on CI with a 1.4 ms small run).
    time(4); time(24);
    const best = (n: number) => Math.min(...[0, 1, 2, 3, 4].map(() => time(n)));
    const small = best(4), large = best(24);
    expect(large).toBeLessThan(Math.max(small, 5) * 20);
  });
});

describe("RT-FIX-21 packet items 8, 7, 5, 16 and 1", () => {
  const saved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-items")).lines;
  it.each(["paint the walls for £500 to a high standard", "Paint the walls for £500 to a high standard."])("8: the saved description never keeps the price: %s", async text => {
    const lines = await saved(text);
    expect(lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([[text.startsWith("p") ? "paint the walls" : "Paint the walls", 50000]]);
    expect(lines[0]!.description.value).not.toMatch(/£|\d/u);
  });
  it("8: words that join more work keep the line whole", () => {
    expect(rows("supply and fit for £3,200 and get the sparky to move two sockets")[0]!.description).toMatch(/move two sockets/u);
  });
  it.each(["Fit the door £400 or 500 depending on the finish.", "fit the door £400 or 500 depending on the finish", "Paint the hall £200 or £300.", "paint the hall two hundred or three hundred pounds"])(
    "7 and 5: an 'or' between two amounts leaves both open with a question: %s", async text => {
      expect((await saved(text)).map(line => line.unitPricePence.value)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(capture(text).questions.map(q => q.question.value).join(" ")).toMatch(/Confirm price/u);
    });
  it("16: a title total matching its one item is counted once, in both readers", async () => {
    // RT-FIX-19/rt-fix-17 merge: a header needs a total cue to stand for the job ("JOB: Kitchen refit £300" is asked).
    const text = "JOB: Kitchen Project £300 total\nITEM: Fit units | £300";
    const lines = await saved(text);
    expect(lines.map(line => line.unitPricePence.value)).toEqual([30000]);
    const job = readSpokenJob("s", text);
    expect(job.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
    expect(job.wholeJobPrice?.pence ?? null).toBe(30000);
  });
  it("16: a plain line in a structured record becomes a row or a question, never dropped", () => {
    const text = "JOB: Kitchen refit\nITEM: Fit units | £300\nPaint the ceiling for £100.";
    const output = capture(text);
    const said = [...output.lines.map(line => line.description.value), ...output.questions.map(q => q.question.value)].join(" ");
    expect(said).toMatch(/£100|Paint the ceiling/u);
    expect(output.lines.some(line => line.unitPricePence.value === 10000 && !/ceiling/iu.test(line.description.value))).toBe(false);
  });
  it.each([
    ["In the kitchen fit six doors at £50 each. In the bathroom replace the taps for £200.", [["fit six doors", "6", 5000], ["replace the taps", "1", 20000]], ["Kitchen", "Bathroom"]],
    ["Kitchen fit six doors for £300. Tile the bathroom floor for £500. Paint the hall for £200.", [["fit six doors", "1", 30000], ["Tile the bathroom floor", "1", 50000], ["Paint the hall", "1", 20000]], ["Kitchen", "Bathroom", "Hall"]],
    ["kitchen fit six doors for three hundred pounds tile the bathroom floor for five hundred pounds paint the hall for two hundred pounds", null, ["Kitchen", "Bathroom", "Hall"]],
  ] as const)("1: saved rows per room, the first priced clause is work and never the title: %s", async (text, want, rooms) => {
    const lines = await saved(text);
    if (want) expect(lines.map(line => [line.description.value, line.quantity.value, line.unitPricePence.value])).toEqual(want);
    if (want) expect(lines.every(line => !/^kitchen\b/iu.test(line.description.value))).toBe(true);
    else expect(lines.map(line => line.unitPricePence.value)).toEqual([30000, 50000, 20000]);
    expect(capture(text).title.value).not.toMatch(/doors|£|pounds/iu);
    expect(room(text)).toEqual(rooms);
  });
});

describe("RT-FIX-21 repair 2 (desktop review 7290500549, P1-1..P1-6, P1-10)", () => {
  const saved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r2")).lines.map(line => [line.quantity.value, line.unitPricePence.value]);
  const money = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r2")).lines
    .reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  it.each(["We won't fit the basin for £150. Paint the hall for £300.", "We will not fit the basin for £150. Paint the hall for £300.", "We're not fitting the basin for £150. Paint the hall for £300."])(
    "1: negated work never prices, only the hall counts: %s", async text => {
      expect(await money(text)).toBe(30000);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value).filter(v => v !== null)).toEqual([30000]);
    });
  it("2: a grouped measure is read whole (1,250 m × £20 = £25,000) or left open", async () => {
    expect(await saved("Lay 1,250 metres at £20 per metre.")).toEqual([["1250", 2000]]);
    expect(await money("Lay 1,250 metres at £20 per metre.")).toBe(2500000);
    expect(await saved("Lay 2.5 metres at £20 per metre.")).toEqual([["2.5", 2000]]);
  });
  it("3: a noun-led compound count is never priced in part", async () => {
    const rowsSaved = await saved("Fit a worktop for £600, and twenty one sockets at £85 each.");
    expect(rowsSaved[0]).toEqual(["1", 60000]);
    expect(rowsSaved[1]![0] === null || rowsSaved[1]![0] === "21").toBe(true);
  });
  it("4: an area at a per-metre rate stays open in both readers; the colloquial 'a metre' is unchanged", async () => {
    expect((await saved("Tile 20 m² at £25 per metre.")).map(([, pence]) => pence)).toEqual([null]);
    expect(readSpokenJob("s", "Tile 20 m² at £25 per metre.").lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(await money("Tile the floor, 12 square metres at 60 pounds a metre.")).toBe(72000);
  });
  it("5: VAT-inclusive room totals and lines never reach net prices", async () => {
    const job = readSpokenJob("s", "Kitchen all in £600 inc. VAT. Fit units. Tile floor.");
    expect(job.areaPrices).toEqual([]);
    for (const text of ["Paint the walls including VAT for £300.", "Paint the walls inc. VAT for £300."]) {
      expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
    }
  });
  it("6: ', and fifty pence' continues the price: one row, open or £20.50", async () => {
    const lines = await saved("Fit the latch for £20, and fifty pence.");
    expect(lines).toHaveLength(1);
    expect(lines[0]![1] === null || lines[0]![1] === 2050).toBe(true);
  });
  it("10: a punctuated list of unpriced counted items reads in linear time", () => {
    // This worker's own CPU time, best of five at each size: wall-clock time on a shared CI runner also counts waiting
    // for a core (it flaked at 33.0 against a 31.8 bound with a 1.6 ms small run).
    const cpuMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
    const time = (n: number) => { const text = Array.from({ length: n }, (_, i) => `${i % 2 ? "Paint" : "Fit"} the wall, and two new boards`).join(", "), start = cpuMs(); try { capture(text); } catch { /* row limit */ } return cpuMs() - start; };
    time(5); const best = (n: number) => Math.min(...[0, 1, 2, 3, 4].map(() => time(n))), small = best(8), large = best(48);
    expect(large).toBeLessThan(Math.max(small, 1) * 20);
  });
});

describe("RT-FIX-21 repair 3: stress-test batches 1 and 2 (SQK-01..10, FZ-1..3)", () => {
  const savedLines = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r3")).lines;
  const money = async (text: string) => (await savedLines(text)).reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  const priced = async (text: string) => (await savedLines(text)).map(line => line.unitPricePence.value);
  it.each(["Paint the walls for £1,500 all in.", "Paint the walls for £12,000 all in."])("SQK-01: a grouped amount is never cut: %s", async text => {
    expect((await priced(text)).every(pence => pence === null || pence >= 150000)).toBe(true);
  });
  it.each(["Fit a new front door for £600. They've already paid £100.", "Fit a new front door for £600. £250 paid up front.", "Fit a new front door for £600. £100 deposit to book the date.",
    "Fit a new front door for £600. She paid £250 last week.", "Fit a new front door for £600. £250 already received.", "Fit a new front door for £600. She's paid a £250 deposit.", "Fit a new front door for £600. I'll need £200 up front."])(
    "SQK-02 / FZ-3: money paid, a deposit or up-front is never a line: %s", async text => {
      expect(await money(text)).toBe(60000);
      expect((await extractCaptureFixture("s", text, "rt-fix-21-r3")).questions.map(q => q.question.value).join(" ")).toMatch(/already paid, a deposit or up-front/u);
    });
  it.each([["Kitchen. Fit a new worktop for £600. Fit three sockets at £85 each. That's £855 for the kitchen.", 85500], ["Fit a door for £300. Paint the hall for £500. The whole job comes to £800.", 80000], ["Fit a door for £300. Paint the hall for £300. The kitchen total is £600.", 60000]] as const)(
    "SQK-03: a said total is never another line: %s", async (text, rows) => {
      expect(await money(text)).toBe(rows);
    });
  it.each(["bathroom take out the old units £250 next in the landing lay a new carpet that's 20 pounds", "Loft plaster the ceiling that's twenty pounds in the living room tile the floor that's 1430 pounds",
    "Loft plaster the ceiling that's twenty pounds and in the living room tile the floor that's 1430 pounds"])("SQK-04 / FZ-1: the opening job is kept with its price open, never dropped: %s", async text => {
    const lines = await savedLines(text);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.some(line => line.unitPricePence.value === null)).toBe(true);
  });
  it.each(["Paint the walls for £360 with VAT.", "Paint the walls for £360 with the VAT.", "Paint the walls for £360 including the VAT.", "Paint the walls for £360 which includes the VAT.",
    "Paint the walls for £360 including V.A.T.", "Paint the walls, with VAT it comes to £360.", "Paint the walls for £360. All prices include VAT."])("SQK-05: a VAT-inclusive price is open, never net: %s", async text => {
    const lines = await savedLines(text);
    expect(lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(lines.some(line => /^[AT]$/u.test(line.description.value))).toBe(false);
  });
  it.each(["Fit a new worktop for £300. Ignore that.", "Fit a new worktop for £300 fit a new basin for £350 cancel the first one"])("SQK-06: a retraction leaves the retracted price open: %s", async text => {
    expect((await priced(text)).includes(30000)).toBe(false);
  });
  it.each(["Paint the walls for £300. We don't need to tile the floor for £150.", "Paint the walls for £300. Don't tile the floor for £150.", "Paint the walls for £300. We can't tile the floor for £150.",
    "Paint the walls for £300. They don't want us to tile the floor for £150.", "Paint the walls for £300. The customer will tile the floor for £150 themselves.",
    "Never mind the patio at £2,000, just paint the walls for £300", "we wont fit the basin for £150. paint the walls for £300", "Paint the walls for £300. Leave the radiators, that would be £350."])(
    "SQK-07 / FZ-2: negated or left work never prices, only the walls count: %s", async text => {
      expect(await money(text)).toBe(30000);
    });
  it("SQK-08: skirting at an area measure is open with a unit question; tiling keeps its pin", async () => {
    expect(await priced("Fit skirting, 12 square metres at £40 a metre.")).toEqual([null]);
    expect(await money("Tile the floor, 12 square metres at 60 pounds a metre.")).toBe(72000);
  });
  it.each(["Fit a basin for three hundred n fifty pounds."])("SQK-10: a price that isn't read whole stays open: %s", async text => {
    expect((await priced(text)).every(pence => pence === null)).toBe(true);
  });
  // RT-FIX-21 repair 5 (#1160 P2): the toilet is its own item now, so the basin's whole price is read and the toilet's
  // unread "two hundred" stays open and asked; never £200 or £350 on one row.
  it("SQK-10: '… and a toilet for two hundred' is its own open row, the basin keeps £150", async () => {
    expect(await priced("Fit a basin for a hundred and fifty pounds and a toilet for two hundred")).toEqual([15000, null]);
  });
  it.each(["Fit 3 sockets at £85.", "Fit three sockets at £85."])("SQK-09: a count at a price without 'each' is open and asked: %s", async text => {
    const proposal = await extractCaptureFixture("s", text, "rt-fix-21-r3");
    expect(proposal.lines.map(line => line.unitPricePence.value)).toEqual([null]);
    expect(proposal.questions.map(q => q.question.value).join(" ")).toMatch(/for each or for all/u);
  });
  it.each([["Fit three sockets at £85 each.", 25500], ["Fit a door for £300.", 30000], ["We won't do the ceiling for £90. Paint the walls for £300.", 30000], ["Not doing the shed, that was £400. Paint the walls for £300.", 30000]] as const)(
    "already-right cases stay right: %s", async (text, total) => {
      expect(await money(text)).toBe(total);
    });
});

describe("RT-FIX-21 repair 3 regression: SQK-12 (an open each-price never crashes capture)", () => {
  it.each(["Loft fit seven sockets at £85 each fit a new front door that's £110", "Garden fit 6 downlights £60 each Then fit 11 radiators sixty pounds each cheers"])("%s", async text => {
    const proposal = await extractCaptureFixture("s", text, "rt-fix-21-sqk12");
    expect(proposal.lines.length).toBeGreaterThan(0);
  });
});

describe("RT-FIX-21 repair 4 (Ben allowed, 1 Dec 09:14): desktop review 7303228521, #1132 7303179105, batch 3 and SQK-13/16", () => {
  const saved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r4")).lines.map(line => [line.quantity.value, line.unitPricePence.value]);
  const readPrices = (text: string) => readSpokenJob("s", text).lines.map(line => line.unitPricePence.value);
  const money = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r4")).lines
    .reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  it.each(["Kitchen all in £600. Fit units. All prices include VAT.", "Bathroom. Tile the floor. Fit a basin. Bathroom all in £600. All prices include VAT."])(
    "all prices include VAT: no room or whole-job price is offered, in either reader: %s", text => {
      const job = readSpokenJob("s", text);
      expect(job.areaPrices).toEqual([]); expect(job.wholeJobPrice).toBeNull();
      expect(job.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    });
  it.each(["Paint the walls for £360. All prices include VAT.", "Replace the skirting boards, with VAT it comes to £360."])("Reader A agrees with capture on VAT-inclusive prices: %s", async text => {
    expect(readPrices(text)).toEqual([null]);
    expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
  });
  it.each(["In the kitchen, we're not fitting the basin for £150. Paint the hall for £300.", "I'm not going to fit a new front door for £150. Paint the hall for £300.",
    "Lay a new carpet for £300. I'm not going to fit a new front door for £150", "We're not going to fit the basin for £150. Paint the hall for £300.", "I am not going to fit the basin for £150. Paint the hall for £300."])(
    "negation after a room or with 'going to' never prices: %s", async text => {
      expect(await money(text)).toBe(30000);
      expect(readPrices(text).filter(pence => pence !== null)).toEqual([30000]);
    });
  it.each(["Fit the front door, £100 deposit.", "Fit the front door, customer already paid £100."])("a deposit or payment in a work clause is never its price: %s", async text => {
    expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
    expect(readPrices(text)).toEqual([null]);
  });
  it.each(["Tile 20 m² at £25 per m.", "Tile 20 m² at £25 per metre."])("an area at a length rate stays open: %s", async text => {
    expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
    expect(readPrices(text)).toEqual([null]);
  });
  it.each(["Tile 10 to 12 square metres at £60 a metre.", "Fit skirting 1/2 metre at £60 per metre.", "Tile 10-12 square metres at £60 a metre."])("a range or fraction before a measure leaves it open: %s", async text => {
    expect(await money(text)).toBe(0);
    expect(readPrices(text)).toEqual([null]);
  });
  it.each(["Fit the door for £200, and three sockets at £85.", "Fit twenty one radiators at thirty five pounds", "Replace twenty five windows at eighty five pounds", "Fit two sockets at £50"])(
    "a count at a price without 'each' is open and asked in both readers: %s", async text => {
      const proposal = await extractCaptureFixture("s", text, "rt-fix-21-r4");
      expect(proposal.lines.filter(line => !/door/iu.test(line.description.value)).map(line => line.unitPricePence.value)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.filter(line => !/door/iu.test(line.description.value)).map(line => line.unitPricePence.value)).toEqual([null]);
    });
  it("a number-word run longer than the read limit is never read from its tail", async () => {
    for (const text of ["Fit door for a zero thousand zero thousand zero thousand zero thousand zero thousand zero thousand five pounds",
      "Fit door for one one one one one one one one one one one one one one pounds"]) {
      expect((await saved(text)).map(([, pence]) => pence)).toEqual([null]);
      expect(readPrices(text)).toEqual([null]);
    }
  });
  it("12 square metres at £25 per square metre is 12 × £25", async () => {
    expect(await saved("Tile 12 square metres at £25 per square metre.")).toEqual([["12", 2500]]);
  });
  it.each(["Kitchen. Fit six doors £50/door.", "Kitchen fit doors £50/door six of them", "Hallway skirting 12 metres £12/m"])("a slash rate is asked about once: %s", text => {
    for (const asked of [parseCaptureFixture("s", text).questions.map(q => q.question.value), readSpokenJob("s", text).questions.map(q => q.text)]) {
      const amount = /£\d+/u.exec(text)![0];
      expect(asked.filter(q => q.includes(amount)).length).toBeLessThanOrEqual(1);
    }
  });
  it("SQK-13: 'no £180 for that' withdraws its own clause; the later jobs keep their rows and prices", async () => {
    const text = "The skip is the customer's, so no £180 for that. Then loft fit a new basin two hundred and forty pounds then in the bedroom er board out the loft that's £15332";
    const prices = (await saved(text)).map(([, pence]) => pence);
    expect(prices).toContain(24000); expect(prices).toContain(1533200); expect(prices).not.toContain(18000);
  });
  it("SQK-16: words glued to a price never move another price onto the wrong work", async () => {
    const text = "Fit a door for three hundred poundsfit a new basin for £200";
    expect((await saved(text)).map(([, pence]) => pence)).not.toContain(20000);
    expect(readPrices(text)).not.toContain(20000);
  });
});

describe("RT-FIX-21 repair 4: stress-test SQK-13..16 (PR #1160 FINDINGS)", () => {
  const saved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-r4b"));
  it("SQK-16: words glued to a price leave the line open; neither price moves", async () => {
    const proposal = await saved("paint the walls for three hundred poundsfit a new basin for a hundred and fifty pounds");
    expect(proposal.lines.map(line => line.unitPricePence.value)).not.toContain(15000);
    expect(proposal.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
  it("SQK-15: a room total said as its own sentence is a said total, never a row", async () => {
    const proposal = await saved("Bathroom. Tile the floor. Fit a new basin. Bathroom total two thousand pounds.");
    expect(proposal.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([["Tile the floor", null], ["Fit a new basin", null]]);
    expect(proposal.questions.map(q => q.question.value).join(" ")).toMatch(/two thousand pounds/u);
  });
  it("SQK-13: the garage job after 'no £180 for that' keeps its row and price", async () => {
    const proposal = await saved("Paint the hall for £300. The skip is the customer's, so no £180 for that. And Bathroom: rewire the garage, that's seven hundred and twenty five pounds, cheers.");
    expect(proposal.lines.map(line => line.unitPricePence.value)).toContain(72500);
    expect(proposal.lines.map(line => line.unitPricePence.value)).not.toContain(18000);
  });
  it.each(["Fit a door for two fifty.", "Fit a door for seventy two fifty.", "Fit a door inc VAT three sixty.", "Fit a door for six hundred bounds.", "Fit a door for £ 300.", "Fit a door for three hundred and fifty.", "Fit a door, call it three hundred."])(
    "SQK-14: an open row whose words say a number gets a price question in both readers: %s", async text => {
      const proposal = await saved(text);
      expect(proposal.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(proposal.questions.some(q => /price/iu.test(q.question.value))).toBe(true);
      expect(readSpokenJob("s", text).questions.some(q => /price/iu.test(q.text))).toBe(true);
    });
  // LATER (own piece, not this round): "every open row gets a price question" for rows said with no price at all
  // ("Hallway. Paint the walls."), which would change the golden walk, single-line and NOPUNC pins.
  it.fails("SQK-14 LATER: a row said with no price gets a price question too", async () => {
    const proposal = await saved("Hallway. Paint the walls.");
    expect(proposal.questions.some(q => /price/iu.test(q.question.value))).toBe(true);
  });
});

// #1156 review 7309804065 and #1132 pre-review 7309821189 (reader P1-3..P1-7): one fail-safe rule. Money words next to a
// payment verb, VAT said anywhere except right after its own amount, a multiplier, or a count-or-price clash are asked
// about, never kept.
describe("RT-FIX-21 reader fail-safe round", () => {
  const all = { capture: (t: string) => parseCaptureFixture("s", t), reader: (t: string) => readSpokenJob("s", t) };
  const asked = (job: { questions: unknown[] }) => job.questions.map(q => JSON.stringify(q)).join("\n");
  const priced = (job: { lines: { unitPricePence: { value: number | null } }[] }) => job.lines.map(line => line.unitPricePence.value).filter(value => value !== null);
  it.each(["JOB: Kitchen\nITEM: Fit door including VAT | £120.00", "JOB: Kitchen, all prices include VAT\nITEM: Fit door | £120.00",
    "JOB: Kitchen\nITEM: Fit door | £120.00 | NOTE: inc VAT"])("a structured ITEM said including VAT keeps no net price: %j", text => {
    for (const job of Object.values(all).map(read => read(text))) {
      expect(priced(job)).toEqual([]);
      expect(asked(job)).toMatch(/VAT/u);
    }
  });
  it.each(["JOB: Kitchen\nITEM: Fit door | £120.00", "JOB: Kitchen\nITEM: Fit door | £120.00 | NOTE: ex VAT", "JOB: Kitchen\nITEM: Fit door plus VAT | £120.00"])(
    "a structured ITEM net or plus VAT keeps its price in capture: %j", text => {
      expect(priced(all.capture(text))).toEqual([12000]);
    });
  it("a room total said including VAT competes with the room's other total, so neither is offered", () => {
    const job = readSpokenJob("s", "In the bathroom tile the floor £300. Bathroom all in £500. Bathroom all in £600 including VAT.");
    expect(job.areaPrices).toEqual([]);
    expect(asked(job)).toMatch(/one including VAT/u);
  });
  it.each(["Paint the walls £300. All inc VAT.", "Paint the walls £300. Prices are all inc VAT.", "Paint the walls £300. Everything I've quoted includes VAT.",
    "Paint the walls £300. VAT is included in all prices.", "Paint the walls £300, tile floor £200, both including VAT.", "JOB: Kitchen\nITEM: Fit door including VAT | £120.00\nITEM: Paint wall | £200.00"])(
    "VAT said anywhere but right after its own amount makes every price asked: %j", text => {
      for (const job of Object.values(all).map(read => read(text))) {
        expect(priced(job)).toEqual([]);
        expect(job.lines.some(line => /\bvat\b/iu.test(line.description.value) && !/^(?:ITEM:\s*)?fit door/iu.test(line.description.value))).toBe(false);
      }
    });
  it.each([["Paint the walls £300 including VAT. Tile floor £200.", [20000]], ["Paint the walls £300 plus VAT. Tile floor £200.", [30000, 20000]]] as const)(
    "VAT right after one amount stays with that amount: %j", (text, kept) => {
      expect(priced(readSpokenJob("s", text))).toEqual(kept);
    });
  it.each(["Fit the front door £400. Customer gave £100.", "Fit the front door £400. They put down one hundred pounds.", "Fit the front door £400. Customer has transferred £100.",
    "Fit the front door £400. They've stumped up £100.", "Fit the front door £400. customer's given a hundred quid"])("money moved by the customer is a payment, never work: %j", text => {
    for (const job of Object.values(all).map(read => read(text))) {
      expect(priced(job)).toEqual([40000]);
      expect(job.lines).toHaveLength(1);
      expect(asked(job)).toMatch(/100|hundred/u);
    }
  });
  it.each(["Fit the tap eighty including parts.", "Fit the tap 80 including parts.", "Hang the door 250 cash.", "Fit the door 300 labour."])(
    "a number before price words is never a count, and its price is asked: %j", text => {
      for (const job of Object.values(all).map(read => read(text))) {
        expect(job.lines.map(line => line.quantity.value).filter(value => value !== null && value !== "1")).toEqual([]);
        expect(priced(job)).toEqual([]);
        expect(asked(job)).toMatch(/price/iu);
      }
    });
  it.each(["Fit sockets ×3 at £85.", "Fit sockets x3 at £85.", "Fit sockets 3 times at £85."])("a multiplier before a price keeps no price: %j", text => {
    for (const job of Object.values(all).map(read => read(text))) expect(priced(job)).toEqual([]);
  });
  it("ordinary work and counts are unchanged", () => {
    expect(priced(readSpokenJob("s", "Take down the wall £500"))).toEqual([50000]);
    expect(readSpokenJob("s", "Fit six sockets").lines[0]!.quantity.value).toBe("6");
    expect(priced(readSpokenJob("s", "Fit two doors for £300"))).toEqual([30000]);
  });
  it("every new pattern stays linear on long hostile input (CPU time)", () => {
    const cpuMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
    // P1-4: "1,1,1,…" restarted the "£X down" branch at every comma (3.9 s at 50k); each new pattern is checked alone here.
    const commas = "1,".repeat(25000), started = cpuMs();
    for (const check of [(t: string) => paymentWords.test(t), (t: string) => allPricesGross.test(t), (t: string) => saysPriceNumber(t), (t: string) => groupCount.test(t)]) check(commas);
    expect(cpuMs() - started).toBeLessThan(500);
    const hostile = ["£1 including VAT ".repeat(3000), "inc VAT ".repeat(6000), "VAT is ".repeat(7000), "eighty including ".repeat(3000), "gave ".repeat(10000), "x3 ".repeat(15000)];
    for (const text of hostile) {
      const start = cpuMs();
      for (const read of Object.values(all)) { try { read(text); } catch { /* row limit */ } }
      expect(cpuMs() - start, text.slice(0, 20)).toBeLessThan(4000);
    }
  }, 120_000);
});

// Pre-review 7310501904 on aeab3d6c: four inputs the base reader asked about were kept by the fail-safe round. Every
// pre-review example from both 1 Dec rounds is pinned here and above, so one fix cannot silently undo another.
describe("RT-FIX-21 fail-safe round 2: pre-review examples stay asked", () => {
  const all = { capture: (t: string) => parseCaptureFixture("s", t), reader: (t: string) => readSpokenJob("s", t) };
  const asked = (job: { questions: unknown[] }) => job.questions.map(q => JSON.stringify(q)).join("\n");
  const priced = (job: { lines: { unitPricePence: { value: number | null } }[] }) => job.lines.map(line => line.unitPricePence.value).filter(value => value !== null);
  it.each(["Fit the front door £400. Customer is giving us £100.", "Fit the front door £400. She is handing me £100 tomorrow.",
    "Fit the front door £400. Customer handing us £100.", "Fit the front door £400. They handed over £100."])("P1-1: giving and handing money is a payment, never work: %j", text => {
    for (const job of Object.values(all).map(read => read(text))) {
      expect(priced(job)).toEqual([40000]);
      expect(job.lines).toHaveLength(1);
      expect(asked(job)).toMatch(/100/u);
    }
  });
  it.each(["Tile the bathroom. Bathroom all in £500. Bathroom all in £600 given the access.", "Rewire the kitchen. Kitchen all in £2500. Kitchen all in £3000 wired and tested."])(
    "P1-2: a work word like given or wired never hides a competing room total: %j", text => {
      const job = readSpokenJob("s", text);
      expect(job.areaPrices).toEqual([]);
      expect(asked(job)).toMatch(/more than one price/u);
    });
  it.each([["Fit 2 fitted wardrobes £1200.", "2"], ["Fit 3 supplied doors £450.", "3"], ["Replace 2 fixed panes £300.", "2"]] as const)(
    "P1-3: a count before a describing word is asked, never hidden: %j", (text, count) => {
      const job = readSpokenJob("s", text);
      expect(asked(job)).toContain(count);
      expect(asked(job)).toMatch(/how many|each/iu);
    });
  it.each(["Fit two fitted wardrobes, three doors on each, at £400 each.", "Hang two fitted blinds and three curtains at £40 each.", "Fit two supplied radiators plus four valves at £50 each."])(
    "P1-4: a later number for another noun is never taken as the count: %j", text => {
      const job = readSpokenJob("s", text);
      for (const line of job.lines) expect(["3", "4"]).not.toContain(line.quantity.value);
      expect(job.questions.length).toBeGreaterThan(0);
    });
  it("P2-5: a left handed door keeps its price", () => {
    expect(priced(readSpokenJob("s", "Fit a left handed door £250."))).toEqual([25000]);
    expect(paymentWords.test("givenchy wallpaper")).toBe(false);
  });
  it("ordinary counts with describing words before no price still read", () => {
    expect(readSpokenJob("s", "Fit six sockets").lines[0]!.quantity.value).toBe("6");
  });
});

// Pre-review 7310926890 on dcea3035: trade wording after giving/wiring/sending stays work; the count rules ask less noise.
describe("RT-FIX-21 fail-safe round 3: pre-review examples", () => {
  const all = { capture: (t: string) => parseCaptureFixture("s", t), reader: (t: string) => readSpokenJob("s", t) };
  const priced = (job: { lines: { unitPricePence: { value: number | null } }[] }) => job.lines.map(line => line.unitPricePence.value).filter(value => value !== null);
  it.each([["Paint the hall, giving them two coats £300.", 30000], ["Fit lights, wiring 4 downlights £200.", 20000], ["Fit sockets, wiring them into the board £120.", 12000],
    ["Clear the rubble, sending them to the tip £80.", 8000], ["Refit the bathroom, giving her a walk-in shower £3000.", 300000], ["Fit sockets, wiring 3 new sockets £150.", 15000]] as const)(
    "P1-4: work wording after a money verb keeps its price: %j", (text, pence) => {
      expect(priced(readSpokenJob("s", text))).toContain(pence);
      expect(paymentWords.test(text)).toBe(false);
    });
  it.each(["Customer is giving us £100", "She is handing me £100", "They sent over £100", "Customer has transferred £100", "He gave 100 pounds", "customer's given a hundred quid"])(
    "money moved by the customer still reads as a payment: %j", text => { expect(paymentWords.test(text)).toBe(true); });
  it("P2-5: a count before each asks nothing new", () => {
    expect(readSpokenJob("s", "Fit two each side, £80 each.").questions.filter(q => /may be a count or part of the price/u.test(JSON.stringify(q)))).toEqual([]);
  });
  it("pre-existing: a count of one before a describing word never lets a later number become the count", () => {
    const job = readSpokenJob("s", "Fit one fitted wardrobe, three doors on each, at £400 each.");
    for (const line of job.lines) expect(line.quantity.value).not.toBe("3");
  });
});

describe("#1156 desktop review 7317100003: \"VAT is included\" after a price is a gross price", () => {
  const totalSaved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-vat-included")).lines
    .reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  it.each(["Paint the wall £300 VAT is included", "Paint the wall £300 VAT's included", "Paint the wall £300, VAT is all included.", "In the kitchen paint the wall £300 VAT is included.",
    // #1168 desktop review 7330368021.
    "Paint the wall £300 VAT’s all included", "Paint the wall £300 VAT's all included.",
    // #1168 desktop review 7330604589: extra spaces between the words.
    "Paint the wall £300 VAT    included", "Paint the wall £300 VAT     is     all     included"])(
    "the net rate stays open in both readers, the builder is asked, and the saved proposal prices nothing: %s", async text => {
      expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(JSON.stringify(capture(text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
      expect(JSON.stringify(readSpokenJob("s", text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
      expect(await totalSaved(text)).toBe(0);
    });
  it("\"VAT is not included\" keeps the said figure and still asks about VAT", () => {
    const read = capture("Paint the wall £300 VAT is not included");
    expect(read.lines.map(line => line.unitPricePence.value)).toEqual([30000]);
    expect(read.questions.map(q => q.question.value).join(" ")).toMatch(/Confirm VAT/u);
  });
});

describe("#1168 desktop review 7329833993: job-wide \"VAT's included\" makes every price gross", () => {
  const totalSaved = async (text: string) => (await extractCaptureFixture("s", text, "rt-fix-21-vat-job-wide")).lines
    .reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0);
  it.each([
    "Paint the wall £300. Tile the floor £200. VAT's included in all prices.",
    "Paint the wall £300. Tile the floor £200. VAT’s included.",
    "Paint the wall £300. Tile the floor £200. VAT is included in all prices.",
    // #1168 desktop review 7329995358: the job-wide words straight after the last price.
    "Paint the wall £300. Tile the floor £200, VAT’s included in all prices.",
    "Paint the wall £300. Tile the floor £200, VAT is included in all prices.",
    "Paint the wall £300. Tile the floor £200 VAT included on everything.",
    "Paint the wall £300. Tile the floor £200 including VAT on all of it.",
    // #1168 desktop review 7330123507: "both" and other scopes wider than one price.
    "Paint the wall £300. Tile the floor £200, VAT is included in both prices.",
    "Paint the wall £300. Tile the floor £200, VAT's included in both.",
    "Paint the wall £300. Tile the floor £200 inc VAT for the two of them.",
    "Paint the wall £300. Tile the floor £200, VAT is included on each of them.",
    // #1168 desktop review 7330368021: "VAT's all included", job-wide and with a scope.
    "Paint the wall £300. Tile the floor £200. VAT's all included.",
    "Paint the wall £300. Tile the floor £200, VAT’s all included in both.",
    "Paint the wall £300. Tile the floor £200. VAT    is    included.",
    // #1181 desktop review 7349258237: whole-job qualifiers after VAT-first words.
    "Paint the wall £300. Tile the floor £200, VAT is included in total.",
    "Paint the wall £300. Tile the floor £200, VAT's included overall.",
    "Paint the wall £300. Tile the floor £200, VAT is included altogether.",
    "Paint the wall £300. Tile the floor £200, VAT included all in.",
    // #1181 desktop review 7349644648: an article or "all (of) the" before the scope word.
    "Paint the wall £300. Tile the floor £200, VAT is included in the total.",
    "Paint the wall £300. Tile the floor £200, VAT's included on the whole job.",
    "Paint the wall £300. Tile the floor £200 including VAT on all of the prices.",
    "Paint the wall £300. Tile the floor £200, VAT is included in all the prices.",
    // #1181 desktop review 7350139458: any scope word wider than "this price" counts as job-wide.
    "Paint the wall £300. Tile the floor £200, VAT is included in the final total.",
    "Paint the wall £300. Tile the floor £200, VAT is included in the overall price.",
    "Paint the wall £300. Tile the floor £200 including VAT across the whole lot.",
    // #1181 desktop review 7350535551: "that"/"this" followed by more words is a wider scope, not a pointer back.
    "Paint the wall £300. Tile the floor £200, VAT is included in that total.",
    "Paint the wall £300. Tile the floor £200, VAT is included on this whole job.",
    // #1181 desktop review 7350947616: a pointer back followed by a wider qualifier, and punctuated "inc." / "incl.".
    "Paint the wall £300. Tile the floor £200, VAT is included in the price for the whole job.",
    "Paint the wall £300. Tile the floor £200, VAT is included in that price for the whole job.",
    "Paint the wall £300. Tile the floor £200 inc. VAT across the whole job.",
    "Paint the wall £300. Tile the floor £200 incl. VAT across the whole job.",
    // #1181 desktop review 7352206768: clause punctuation between the VAT words and the scope.
    "Paint the wall £300. Tile the floor £200, VAT is included, for the whole job.",
    "Paint the wall £300. Tile the floor £200 including VAT, on everything.",
    "Paint the wall £300. Tile the floor £200 inc VAT – for the lot.",
  ])("no net rate is kept in either reader, the builder is asked, and the saved proposal prices nothing: %s", async text => {
    expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(JSON.stringify(capture(text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
    expect(JSON.stringify(readSpokenJob("s", text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
    expect(await totalSaved(text)).toBe(0);
  });
  it.each([
    "Paint the wall £300. Tile the floor £200, VAT is included in the price.",
    "Paint the wall £300. Tile the floor £200, VAT is included in that.",
    "Paint the wall £300. Tile the floor £200 including VAT for this one.",
    "Paint the wall £300. Tile the floor £200, VAT is included in it.",
    "Paint the wall £300. Tile the floor £200, VAT is included in the price",
    "Paint the wall £300. Tile the floor £200, VAT is included, for this one.",
  ])("a single-price scope straight after the last price stays with that price only: %s", text => {
    expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([30000, null]);
  });
  it.each([
    "Paint the wall £300. Tile the floor £200 including V. A. T. across the whole job.",
    "Paint the wall £300. Tile the floor £200 including V.A.T. across the whole job.",
    // #1181 desktop review 7352206768: a semicolon splits a row off, but no price is kept as net.
    "Paint the wall £300. Tile the floor £200, VAT's included; across the whole job.",
  ])("#1181 desktop reviews 7350535551 and 7352206768: a job-wide VAT qualifier creates exactly the two original work rows: %s", async text => {
    expect(capture(text).lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(capture(text).lines.map(line => line.description.value)).toEqual(["Paint the wall", "Tile the floor"]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)).toEqual([null, null]);
    expect(readSpokenJob("s", text).lines.map(line => line.description.value)).toEqual(["Paint the wall", "Tile the floor"]);
    expect(JSON.stringify(capture(text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
    expect(JSON.stringify(readSpokenJob("s", text).questions)).toMatch(/confirm (?:each |the )?prices? before VAT/iu);
    expect(await totalSaved(text)).toBe(0);
  });
  it.each(["VAT's not included", "VAT is not included"])("\"%s\" said job-wide is not read as gross: both figures are kept", phrase => {
    const text = `Paint the wall £300. Tile the floor £200. ${phrase}.`;
    expect(capture(text).lines.map(line => line.unitPricePence.value).slice(0, 2)).toEqual([30000, 20000]);
    expect(readSpokenJob("s", text).lines.map(line => line.unitPricePence.value).slice(0, 2)).toEqual([30000, 20000]);
  });
});

it("#1168 desktop review 7330604589: long runs of spaces or repeated VAT words are scanned in linear time", () => {
  const started = performance.now();
  for (const text of [`Paint the wall £300 VAT${" ".repeat(50000)}x`, "vat ".repeat(20000), `£300 VAT is${" ".repeat(50000)}all`])
    expect([grossVat.test(text), allPricesGross.test(text)]).toEqual([false, false]);
  expect(performance.now() - started).toBeLessThan(5000);
});

describe("#1168 desktop review 7330838065: a room price said including VAT stays gross across a long gap", () => {
  const gap = " ".repeat(50);
  it.each([`Kitchen all in £600 VAT is${gap}included. Fit units.`, "Kitchen all in £600 VAT is included. Fit units.", `Kitchen all in £600 VAT’s${gap}all${gap}included. Fit units.`])(
    "the room price is held back as gross, the builder is asked for the price before VAT, and nothing is saved priced: %s", async text => {
      const read = readSpokenJob("s", text);
      expect(read.lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(JSON.stringify(read.questions)).toMatch(/That price includes VAT; confirm the price before VAT/u);
      const saved = (await extractCaptureFixture("s", text, "rt-fix-21-vat-room-gap")).lines;
      expect(saved.reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0)).toBe(0);
    });
});


describe("#1181 reviews 7352635991 / 7352770471: VAT scope survives reading and proposal serialization", () => {
  const beforeVat = /confirm (?:each |the )?prices? before VAT/iu;
  const cases = [
    ["Paint the wall £300. Tile the floor £200. In total £500, VAT is included.", ["Paint the wall", "Tile the floor"], [null, null], 0],
    ["Paint the wall £300 V.A.T. is included.", ["Paint the wall"], [null], 0],
    ["Paint the wall £300 V. A. T. is included.", ["Paint the wall"], [null], 0],
    ["Paint the wall £300. Tile the floor £200, VAT is included throughout.", ["Paint the wall", "Tile the floor"], [null, null], 0],
    ["Paint the wall £300 plus VAT. Tile the floor £200, VAT is included throughout.", ["Paint the wall", "Tile the floor"], [30000, null], 30000],
    ["Paint the wall £300 including VAT; in the kitchen fit the units £200 plus VAT", ["Paint the wall", "fit the units"], [null, 20000], 20000],
    ["Paint the wall £300. Tile the floor £200, VAT’s included; across the whole job.", ["Paint the wall", "Tile the floor"], [null, null], 0],
    ["Paint the wall £300. Tile the floor £200, VAT is included, for the whole job.", ["Paint the wall", "Tile the floor"], [null, null], 0],
    ["Paint the wall £300. Tile the floor £200 including VAT for this one.", ["Paint the wall", "Tile the floor"], [30000, null], 30000],
  ] as const;
  it.each(cases)("keeps exact rows, pence and the before-VAT request: %s", async (text, descriptions, prices, net) => {
    const proposal = capture(text), reader = readSpokenJob("s", text);
    // extractCaptureFixture validates/serializes the proposal returned to CaptureApplication for persistence.
    const saved = await extractCaptureFixture("s", text, "rt-fix-21-vat-1181");
    for (const job of [proposal, reader, saved]) {
      // Preserve each reader's existing description format, including untrimmed net-VAT qualifiers.
      const expected = job === reader ? descriptions : descriptions.map(description =>
        description === "Paint the wall" && text.includes("£300 plus VAT") ? "Paint the wall £300 plus VAT"
          : description === "fit the units" ? "fit the units £200 plus VAT"
          : description === "Tile the floor" && text.includes("included, for the whole job") ? "Tile the floor £200, VAT is included, for the whole job" : description);
      expect(job.lines.map(line => line.description.value)).toEqual(expected);
      expect(job.lines.map(line => line.unitPricePence.value)).toEqual(prices);
      const pricedLines = job === reader ? toJobRecordProposal(reader).lines : job.lines;
      expect(pricedLines.reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0)).toBe(net);
      expect(JSON.stringify(job.questions)).toMatch(beforeVat);
    }
    expect(reader.areaPrices).toEqual([]);
    if (text.includes("£200 plus VAT")) {
      for (const questions of [proposal.questions, reader.questions, saved.questions])
        expect(JSON.stringify(questions)).toMatch(/Confirm VAT:.*£200 plus VAT/u);
    }
  });
  it.each(["V.A.T.", "V. A. T."])("never offers the gross room price with terminal %s", async vat => {
    const text = `Kitchen all in £600 ${vat} is included. Fit units.`;
    const proposal = capture(text), reader = readSpokenJob("s", text);
    const saved = await extractCaptureFixture("s", text, "rt-fix-21-vat-1181-room");
    expect(reader.areaPrices).toEqual([]);
    expect(reader.wholeJobPrice).toBeNull();
    for (const job of [proposal, reader, saved]) {
      expect(job.lines.map(line => line.description.value)).toEqual([job === reader ? "Fit units" : text]);
      expect(job.lines.map(line => line.unitPricePence.value)).toEqual([null]);
      expect(JSON.stringify(job.questions)).toMatch(beforeVat);
      expect(job.lines.reduce((sum, line) => sum + (lineTotalPence({ quantity: line.quantity.value, unitPricePence: line.unitPricePence.value }) ?? 0), 0)).toBe(0);
    }
  });
});
