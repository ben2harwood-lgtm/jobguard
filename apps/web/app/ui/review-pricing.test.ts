import { describe, expect, it } from "vitest";
import { MAX_MONEY_PENCE } from "@jobguard/core";
// The parser is not a package export; the test reads its source so the four examples run end to end.
import { parseCaptureFixture } from "../../../../packages/ai/src/capture-fixture-parser";
import { absorbedText, combinedPrice, combineLabel, countsTowardTotal, lineTotalPence, mergeableRows, moveToRoom, onePriceBlocked, onePriceDescription, onePricePricedWording, onePriceForRoom, onePriceNote, originNote, priceFromText,
  renameRoom, roomName, roomsOf, roomTotal, roomTotalLabel, runningTotal, splitBeforeLabel, splitChildQuantity, totalLabel, wholeJobLabel, wholeJobWords } from "./review-pricing";

type Row = { scopeItemId: string; quantity: string | null; unit: string | null; unitPricePence: number | null; disposition: string; parentScopeItemIds: string[] };
// As review-proposal's fresh(): each parser line becomes a proposed review row.
function rows(text: string) {
  const proposal = parseCaptureFixture("fictional-sq2", text);
  const lines: Row[] = proposal.lines.map((line, index) => ({ scopeItemId: `s${index}`, quantity: line.quantity.value, unit: line.unit.value,
    unitPricePence: line.unitPricePence.value, disposition: "proposed", parentScopeItemIds: [] }));
  return { lines, questions: proposal.questions.map(q => ({ question: q.question.value })) };
}
const row = (id: string, quantity: string | null, unitPricePence: number | null, disposition = "accepted", parents: string[] = []): Row =>
  ({ scopeItemId: id, quantity, unit: "item", unitPricePence, disposition, parentScopeItemIds: parents });

describe("Ben's four spoken examples through the review total", () => {
  it("four items with no prices: all four rows need a price", () => {
    const { lines } = rows("strip out the old kitchen fit six base units hang the new doors paint the walls");
    expect(totalLabel(runningTotal(lines))).toBe("Total so far £0.00 · incomplete: 4 rows need a price");
  });
  it("£200 and £600 with one open: £800 so far, incomplete", () => {
    const { lines } = rows("strip out the old kitchen for two hundred pounds fit the new units for six hundred pounds paint the walls");
    expect(totalLabel(runningTotal(lines))).toBe("Total so far £800.00 · incomplete: 1 row needs a price");
  });
  it("£200 and £60: £260, complete", () => {
    const { lines } = rows("paint the walls two hundred pounds and fit the door sixty pounds");
    expect(totalLabel(runningTotal(lines))).toBe("Total so far £260.00 · complete");
  });
  it("the whole-job figure is shown beside the total and never added to a row", () => {
    const { lines, questions } = rows("strip out the old kitchen fit the new units paint the walls eight hundred pounds for the whole job");
    expect(lines.every(line => line.unitPricePence === null)).toBe(true);
    const words = wholeJobWords(questions)!;
    expect(wholeJobLabel(words, runningTotal(lines))).toEqual(["You said “eight hundred pounds for the whole job”. It isn't added to any row.", "Rows add up to £0.00 so far"]);
    const door = rows("supply and fit one door for three hundred pounds");
    expect(totalLabel(runningTotal(door.lines))).toBe("Total so far £300.00 · complete");
    expect(wholeJobLabel(words, runningTotal(door.lines))[1]).toBe("Rows add up to £300.00");
  });
  it("six doors at fifty pounds each: £300 from the quantity and the rate", () => {
    expect(lineTotalPence(rows("fit six doors at fifty pounds each").lines[0]!)).toBe(30000);
  });
});

describe("combine and split never invent a figure", () => {
  it("combining priced rows keeps their sum; one unpriced or a non-numeric quantity leaves it blank", () => {
    expect(combinedPrice([row("a", "1", 20000), row("b", "2", 3000)])).toEqual({ unitPricePence: 26000, unpriced: 0 });
    expect(combineLabel(3, combinedPrice([row("a", "1", 20000), row("b", "1", 6000), row("c", "1", null)])))
      .toBe("Combined from 3 rows · 1 had no price, so this needs a price");
    expect(combinedPrice([row("a", "some", 20000), row("b", "1", 6000)]).unitPricePence).toBeNull();
    expect(combineLabel(2, combinedPrice([row("a", "1", 20000), row("b", "1", 6000)]))).toBe("Combined from 2 rows · £260.00");
    expect(combinedPrice([row("a", "1", MAX_MONEY_PENCE), row("b", "1", 1)]).unitPricePence).toBeNull();
  });
  it("second desktop review P2-7: splitting six doors leaves each part's quantity open and shows the six to share", () => {
    expect(splitChildQuantity("6")).toBeNull();
    expect(splitChildQuantity("1")).toBe("1");
    expect(splitChildQuantity(null)).toBe("1");
    // QD-05: one measured unit is shared out too, so a day split into morning and afternoon is not quoted as two days.
    expect(splitChildQuantity("1", "day")).toBeNull();
    expect(splitChildQuantity("1", "m²")).toBeNull();
    expect(splitChildQuantity("1", "item")).toBe("1");
    expect(splitChildQuantity("1", "")).toBe("1");
    expect(splitBeforeLabel(18000, "1", "day")).toBe("Before the split: £180.00 for the whole row · 1 day to share between the parts");
    expect(splitBeforeLabel(18000, "1", "item")).toBe("Before the split: £180.00 for the whole row");
    const parent = { ...row("p", "6", 5000, "split"), unit: "door" };
    const parts = [row("a", null, null, "proposed", ["p"]), row("b", null, null, "proposed", ["p"])];
    expect(originNote(parts[0]!, [parent, ...parts])).toBe("Before the split: £300.00 for the whole row · 6 door to share between the parts");
    // With no quantity, a part has no total, so priced parts never add up to twelve doors.
    expect(runningTotal([parent, { ...parts[0]!, unitPricePence: 5000 }, { ...parts[1]!, unitPricePence: 7000 }]).complete).toBe(false);
  });
  it("split parts start blank, show the figure before the split, and the total is incomplete until both are priced", () => {
    const parent = row("p", "1", 26000, "split");
    const parts = [row("a", "1", null, "proposed", ["p"]), row("b", "1", null, "proposed", ["p"])];
    expect(originNote(parts[0]!, [parent, ...parts])).toBe("Before the split: £260.00 for the whole row");
    expect(splitBeforeLabel(null)).toBe("Before the split: this row had no price");
    expect(totalLabel(runningTotal([parent, ...parts]))).toBe("Total so far £0.00 · incomplete: 2 rows need a price");
    const priced = [parent, { ...parts[0]!, unitPricePence: 16000 }, { ...parts[1]!, unitPricePence: 10000 }];
    expect(totalLabel(runningTotal(priced))).toBe("Total so far £260.00 · complete");
  });
  it("dismissed, split-away and merged-away rows are not counted", () => {
    const lines = [row("a", "1", 1000, "dismissed"), row("b", "1", 2000, "split"), row("c", "1", 3000, "merged"), row("d", "1", 4000, "merged"),
      row("e", "1", 7000, "accepted", ["c", "d"])];
    expect(runningTotal(lines)).toEqual({ pence: 7000, counted: 1, unpriced: 0, complete: true });
    expect(originNote(lines[4]!, lines)).toBe("Combined from 2 rows · £70.00");
  });
});

describe("price box and rounding", () => {
  it("rounds a line once with the quote's own rule (half to even at the penny), as the saved scope does", () => {
    expect(lineTotalPence(row("a", "2.5", 1001))).toBe(2502);
    expect(lineTotalPence(row("a", "2.5", 1003))).toBe(2508);
    expect(lineTotalPence(row("a", "0", 1000))).toBeNull();
  });
  it("reads plain pounds, leaves blank as no price, and refuses anything else or an amount over the limit", () => {
    expect(priceFromText("120")).toEqual({ pence: 12000, error: null });
    // #1088 finding 4: a lone "£" never clears a saved price without saying so.
    for (const lone of ["£", " £ ", "£  "]) expect(priceFromText(lone).pence).toBeNull(), expect(priceFromText(lone).error).toMatch(/amount after the £/u);
    expect(priceFromText("£ 120")).toEqual({ pence: 12000, error: null });
    expect(priceFromText("   ")).toEqual({ pence: null, error: null });
    expect(priceFromText("£1,250.50")).toEqual({ pence: 125050, error: null });
    expect(priceFromText(" ")).toEqual({ pence: null, error: null });
    expect(priceFromText("twelve").pence).toBeNull();
    expect(priceFromText("12.345").error).not.toBeNull();
    for (const typed of ["12,50", "1,25", "1,2345", ",500", "1,000,00"]) expect(priceFromText(typed)).toEqual({ pence: null, error: "Use commas only between thousands, for example 1,250.50." });
    expect(priceFromText("12,500").pence).toBe(1250000);
    expect(priceFromText(String(MAX_MONEY_PENCE)).error).toBe("Price exceeds the application limit.");
  });
});

describe("merge guard", () => {
  const row = (id: string, disposition: string) => ({ id, disposition });
  it("combines only proposed or accepted rows, two or more", () => {
    const lines = [row("a", "proposed"), row("b", "accepted"), row("c", "dismissed"), row("d", "split"), row("e", "merged")];
    expect(mergeableRows(lines, ["a", "b"])?.map(line => line.id)).toEqual(["a", "b"]);
    expect(mergeableRows(lines, ["a"])).toBeNull();
    for (const away of ["c", "d", "e"]) expect(mergeableRows(lines, ["a", "b", away])).toBeNull();
  });
});

// V2-SQ-D: rooms. A seeded generator keeps the "random row sets" repeatable.
type RoomLine = Row & { id: string; room: string; description: string; origin: "proposal" | "human"; category: string;
  dismissalReason: string | null; sourceExcerpt: string | null };
function seeded(seed: number) { return () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648; }
function randomRows(next: () => number, count: number): RoomLine[] {
  const rooms = ["Kitchen", "Bathroom", "Landing", "Whole job"], dispositions = ["accepted", "proposed", "dismissed", "merged", "split"];
  return Array.from({ length: count }, (_, i) => ({ id: `r${i}`, scopeItemId: `s${i}`, room: rooms[Math.floor(next() * rooms.length)]!,
    description: `row ${i}`, origin: "proposal" as const, category: "Other", dismissalReason: null, sourceExcerpt: null, parentScopeItemIds: [],
    quantity: next() < 0.15 ? null : ["1", "2", "2.5", "0.333", "12"][Math.floor(next() * 5)]!, unit: "item",
    unitPricePence: next() < 0.2 ? null : Math.floor(next() * 250000), disposition: dispositions[Math.floor(next() * dispositions.length)]! }));
}
const sumRooms = (lines: RoomLine[]) => roomsOf(lines).reduce((all, room) => all + roomTotal(lines, room).pence, 0);

describe("V2-SQ-D rooms", () => {
  it("room subtotals add up to the job total, to the penny, for random row sets", () => {
    const next = seeded(7);
    for (let run = 0; run < 300; run++) {
      const lines = randomRows(next, 1 + Math.floor(next() * 14));
      const total = runningTotal(lines);
      expect(sumRooms(lines)).toBe(total.pence);
      expect(roomsOf(lines).reduce((all, room) => all + roomTotal(lines, room).unpriced, 0)).toBe(total.unpriced);
    }
  });
  it("a move changes only the two room subtotals involved, and nothing on the row but its room", () => {
    const next = seeded(11);
    for (let run = 0; run < 200; run++) {
      const lines = randomRows(next, 2 + Math.floor(next() * 10)), row = lines[Math.floor(next() * lines.length)]!;
      const to = ["Kitchen", "Bathroom", "Landing", "Whole job", "Loft"].find(room => room !== row.room)!;
      const moved = moveToRoom(lines, row.id, to);
      expect(runningTotal(moved).pence).toBe(runningTotal(lines).pence);
      for (const room of new Set([...roomsOf(lines), ...roomsOf(moved)])) {
        if (room !== row.room && room !== to) expect(roomTotal(moved, room)).toEqual(roomTotal(lines, room));
      }
      const after = moved.find(line => line.id === row.id)!;
      expect({ ...after, room: row.room }).toEqual(row);
      expect(sumRooms(moved)).toBe(runningTotal(moved).pence);
    }
  });
  it("one price for a room gives exactly one priced row, and the room comes to the typed figure", () => {
    const next = seeded(13);
    let ids = 0;
    for (let run = 0; run < 200; run++) {
      const lines = randomRows(next, 1 + Math.floor(next() * 10)), room = lines[0]!.room, pence = Math.floor(next() * 900000);
      const before = lines.filter(line => line.room === room && countsTowardTotal(line));
      const after = onePriceForRoom(lines, room, pence, () => `new${ids++}`);
      const counted = after.filter(line => line.room === room && countsTowardTotal(line));
      if (!before.length) { expect(after).toEqual(lines); continue; }
      // #1132: a room whose rows can't all be named in one 500-character row is never turned into one price.
      const combined = before.length > 1;
      if (onePriceBlocked(room, before)) { expect(after).toEqual(lines); continue; }
      // #1132 review: one row keeps its identity and its measure in its own words.
      if (!combined) expect(counted[0]).toMatchObject({ id: before[0]!.id, scopeItemId: before[0]!.scopeItemId, description: absorbedText(before[0]!) });
      expect(counted).toHaveLength(1);
      expect(counted[0]).toMatchObject({ quantity: "1", unit: "item", unitPricePence: pence, disposition: "accepted" });
      expect(roomTotal(after, room)).toMatchObject({ pence, unpriced: 0, complete: true });
      if (combined) {
        expect(counted[0]!.parentScopeItemIds).toEqual(before.map(line => line.scopeItemId));
        expect(before.every(row => after.find(line => line.id === row.id)!.disposition === "merged")).toBe(true);
        // The quote still names each task: the absorbed rows' own words, in order.
        expect(counted[0]!.description).toBe(onePriceDescription(room, before));
        expect(counted[0]!.description).toBe(`${room}: ${before.map(absorbedText).join("; ")}`);
        // Every other row is unchanged apart from being marked merged, so undo (the saved rows) restores them exactly.
        for (const row of before) expect({ ...after.find(line => line.id === row.id)!, disposition: row.disposition }).toEqual(row);
      }
      for (const other of roomsOf(lines)) if (other !== room) expect(roomTotal(after, other)).toEqual(roomTotal(lines, other));
      expect(sumRooms(after)).toBe(runningTotal(after).pence);
    }
  });
  it("an unpriced row in a room never becomes £0", () => {
    const lines: RoomLine[] = [
      { ...row("a", "1", null), id: "a", room: "Bathroom", description: "Tile the floor", origin: "proposal", category: "Tiling", dismissalReason: null, sourceExcerpt: null },
      { ...row("b", "2", 5000), id: "b", room: "Bathroom", description: "Fit two rails", origin: "proposal", category: "Plumbing", dismissalReason: null, sourceExcerpt: null },
    ];
    expect(roomTotalLabel(roomTotal(lines, "Bathroom"))).toBe("£100.00 · incomplete: 1 row needs a price");
    const moved = moveToRoom(lines, "a", "Kitchen");
    expect(moved.find(line => line.id === "a")!.unitPricePence).toBeNull();
    expect(roomTotalLabel(roomTotal(moved, "Kitchen"))).toBe("£0.00 · incomplete: 1 row needs a price");
    const renamed = renameRoom(lines, "Bathroom", "En-suite");
    expect(renamed.map(line => [line.room, line.unitPricePence])).toEqual([["En-suite", null], ["En-suite", 5000]]);
    expect(roomTotalLabel(roomTotal([], "Loft"))).toBe("No rows yet");
  });
  it("one price notes the itemised figure beside the room price, never a second total", () => {
    expect(onePriceNote(combinedPrice([{ quantity: "1", unitPricePence: 30000 }, { quantity: "2", unitPricePence: 5000 }]), 35000))
      .toBe("Itemised came to £400.00 · room price £350.00");
    expect(onePriceNote(combinedPrice([{ quantity: "1", unitPricePence: null }]), 35000)).toBe("Itemised incomplete · room price £350.00");
  });
  it("rooms come in first-spoken order with the whole job last, and names follow the review contract", () => {
    const named = (room: string) => ({ room });
    expect(roomsOf([named("Whole job"), named("Kitchen"), named("Bathroom"), named("Kitchen")], ["Loft"])).toEqual(["Kitchen", "Bathroom", "Loft", "Whole job"]);
    expect(roomName("  Loft  ")).toBe("Loft");
    expect(roomName("   ")).toBeNull();
    expect(roomName("x".repeat(101))).toBeNull();
  });
});

describe("V2-SQ-D one-price scope text", () => {
  const r = (description: string, quantity: string | null = "1", unit: string | null = "item") => ({ description, quantity, unit });
  it("names every absorbed row with its own words, quantity and unit, in order (#1132)", () => {
    expect(onePriceDescription("Bathroom", [r("tile the floor"), r(" fit two sockets ")])).toBe("Bathroom: tile the floor; fit two sockets");
    expect(onePriceDescription("Kitchen", [r("fit doors", "6", "door"), r("fit handles", "6", "handle"), r("skim", "12.5", "m2")]))
      .toBe("Kitchen: fit doors (6 door); fit handles (6 handle); skim (12.5 m2)");
    expect(absorbedText(r("paint", "2", null))).toBe("paint (× 2)");
    expect(absorbedText(r("move sockets", "2", "item"))).toBe("move sockets (× 2)");
    expect(absorbedText(r("paint", null, null))).toBe("paint");
  });
  it("#1132 review 3/4: one price on a single measured row keeps the 20 m² and the row's own identity", () => {
    const floor = { id: "a", scopeItemId: "sa", room: "Bathroom", description: "Lay flooring", parentScopeItemIds: [], quantity: "20", unit: "m²",
      unitPricePence: 4500, disposition: "accepted", origin: "proposal" as const, category: "Flooring", dismissalReason: null, sourceExcerpt: null };
    expect(onePriceForRoom([floor], "Bathroom", 60000, () => "new")).toEqual([{ ...floor, description: "Lay flooring (20 m²)", quantity: "1", unit: "item", unitPricePence: 60000, priceBasis: "room_total" }]);
    const plain = { ...floor, quantity: "1", unit: "item" };
    expect(onePriceForRoom([plain], "Bathroom", 60000, () => "new")).toEqual([{ ...plain, unitPricePence: 60000, priceBasis: "room_total" }]);
    // Too long to keep its measure: nothing changes, and one price is not offered.
    const long = { ...floor, description: "x".repeat(495) };
    expect(onePriceBlocked("Bathroom", [long])).toBe(true);
    expect(onePriceForRoom([long], "Bathroom", 60000, () => "new")).toEqual([long]);
  });
  it("#1132 review: a row whose wording says a price is never folded into one room price", () => {
    const floor = { id: "a", scopeItemId: "sa", room: "Bathroom", description: "tile the floor", parentScopeItemIds: [], quantity: "1", unit: "item",
      unitPricePence: 50000, disposition: "accepted", origin: "proposal" as const, category: "Tiling", dismissalReason: null, sourceExcerpt: null };
    const sockets = { ...floor, id: "b", scopeItemId: "sb", description: "move two sockets ninety pounds and in the hallway", unitPricePence: 9000 };
    expect(onePricePricedWording([floor, sockets])).toEqual([sockets]);
    expect(onePriceBlocked("Bathroom", [floor, sockets])).toBe(true);
    expect(onePriceBlocked("Bathroom", [sockets])).toBe(true);
    expect(onePriceForRoom([floor, sockets], "Bathroom", 90000, () => "new")).toEqual([floor, sockets]);
    const reworded = { ...sockets, description: "move two sockets" };
    expect(onePriceBlocked("Bathroom", [floor, reworded])).toBe(false);
    expect(onePriceForRoom([floor, reworded], "Bathroom", 90000, () => "new").filter(row => countsTowardTotal(row)).map(row => row.description)).toEqual(["Bathroom: tile the floor; move two sockets"]);
  });
  it("#1132 review 4: renaming a room renames a one-price row's room prefix and keeps the builder's other words", () => {
    const rows = [{ room: "Bathroom", description: "Bathroom: Tile the floor; Fit taps", parentScopeItemIds: ["a", "b"] },
      { room: "Bathroom", description: "Bathroom: fan as agreed", parentScopeItemIds: [] }, { room: "Hall", description: "Hall: paint", parentScopeItemIds: ["c", "d"] }];
    expect(renameRoom(rows, "Bathroom", "En-suite").map(r => [r.room, r.description])).toEqual([
      ["En-suite", "En-suite: Tile the floor; Fit taps"], ["En-suite", "Bathroom: fan as agreed"], ["Hall", "Hall: paint"]]);
  });
  it("second desktop review P2-9: moving a one-price row to another room moves its room prefix with it", () => {
    const rows = [{ id: "x", room: "Bathroom", description: "Bathroom: tile floor; fit basin", parentScopeItemIds: ["a", "b"] },
      { id: "y", room: "Bathroom", description: "Bathroom: fan as agreed", parentScopeItemIds: [] }];
    expect(moveToRoom(rows, "x", "Kitchen").map(r => [r.room, r.description])).toEqual([["Kitchen", "Kitchen: tile floor; fit basin"], ["Bathroom", "Bathroom: fan as agreed"]]);
    expect(moveToRoom(rows, "y", "Kitchen")[1]).toEqual({ ...rows[1], room: "Kitchen" });
    const long = [{ id: "x", room: "Bathroom", description: `Bathroom: ${"t".repeat(488)}`, parentScopeItemIds: ["a", "b"] }];
    expect(moveToRoom(long, "x", "Upstairs kitchen")[0]).toEqual({ ...long[0], room: "Upstairs kitchen", description: "t".repeat(488) });
  });
  it("fourth desktop review P2-7: one room price is refused while a row's unit states a rate", () => {
    const labour = { description: "Labour", unit: "day (£180/day)", quantity: "2" };
    expect(onePricePricedWording([labour])).toEqual([labour]);
    expect(onePricePricedWording([{ ...labour, unit: "day" }])).toEqual([]);
    expect(onePriceBlocked("Bathroom", [labour])).toBe(true);
  });
  it("never cuts work: too much to name in 500 characters returns null, so the room stays itemised", () => {
    expect(onePriceDescription("Bathroom", Array.from({ length: 40 }, (_, i) => r(`task number ${i + 1} with some words`)))).toBeNull();
    expect(onePriceDescription("Bathroom", [r("x".repeat(470)), r("tile the floor and walls")])).toBeNull();
    const rows = [{ id: "a", scopeItemId: "sa", room: "Bathroom", description: "x".repeat(300), parentScopeItemIds: [], quantity: "1", unit: "item",
      unitPricePence: 100, disposition: "proposed", origin: "proposal" as const, category: "Other", dismissalReason: null, sourceExcerpt: null },
    { id: "b", scopeItemId: "sb", room: "Bathroom", description: "y".repeat(300), parentScopeItemIds: [], quantity: "1", unit: "item",
      unitPricePence: 100, disposition: "proposed", origin: "proposal" as const, category: "Other", dismissalReason: null, sourceExcerpt: null }];
    expect(onePriceForRoom(rows, "Bathroom", 90000, () => "new")).toEqual(rows);
  });
});
