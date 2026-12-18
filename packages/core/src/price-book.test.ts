import { describe, expect, it } from "vitest";
import { priceBookRateV1, priceFromBook, sellPencePerUnit, type PriceBookRate, type PriceableLine } from "./price-book.js";

let next = 0;
const rate = (changes: Partial<PriceBookRate> = {}): PriceBookRate => ({
  rateId: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`, revision: 1, kind: "item", name: "Double socket",
  trade: "Electrics", unit: "each", pencePerUnit: 6_500, markupBasisPoints: 0, ...changes,
});
const line = (changes: Partial<PriceableLine> = {}): PriceableLine => ({
  description: "Fit six double sockets", unit: "socket", trade: "Electrics", unitPricePence: null, ...changes,
});

describe("PB-07 price book matching", () => {
  it("never uses a fitted socket rate for removal", () => {
    const removal = line({ description: "Remove double sockets", quantity: "2" });
    const fitted = rate(), remove = rate({ name: "Remove double socket" });
    expect(priceFromBook([removal], [fitted])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    expect(priceFromBook([removal], [fitted, remove])[0]).toMatchObject({ source: "price_book", rate: { rateId: remove.rateId } });
  });

  it("leaves fencing with materials open even when the only rate is labour", () => {
    const labour = rate({ kind: "labour", name: "Fencing day", trade: "Groundworks", unit: "day" });
    const fencing = line({ description: "Fencing with materials", trade: "Groundworks", unit: "days", quantity: "2" });
    for (const description of ["Fencing with materials", "Fencing including materials", "Fencing includes materials",
      "Fencing inc. materials", "Fencing incl materials", "Fencing with all materials", "Fencing (materials included)"]) {
      expect(priceFromBook([{ ...fencing, description }], [labour])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    }
    const fitted = rate({ name: "Fencing with materials", trade: "Groundworks", unit: "day" });
    expect(priceFromBook([fencing], [labour, fitted])[0]).toMatchObject({ source: "price_book", rate: { rateId: fitted.rateId } });
  });

  it("only reads 3 as a count of panel doors when the quantity confirms it", () => {
    const door = rate({ name: "Panel door", trade: "Carpentry" });
    const doors = line({ description: "Fit 3 panel doors", trade: "Carpentry", unit: "doors", quantity: "1" });
    expect(priceFromBook([doors, { ...doors, quantity: "3" }], [door])).toMatchObject([
      { source: "needs_price", unitPricePence: null }, { source: "price_book", rate: { rateId: door.rateId } },
    ]);
  });

  it("keeps the 5 in a 5 lever lock as part of its name", () => {
    const lock = rate({ name: "Lever lock", trade: "Carpentry" });
    const fiveLever = rate({ name: "5 lever lock", trade: "Carpentry" });
    const one = line({ description: "5 lever lock", trade: "Carpentry", unit: "each", quantity: "1" });
    expect(priceFromBook([one], [lock])[0]).toMatchObject({ source: "needs_price", unitPricePence: null });
    expect(priceFromBook([one], [lock, fiveLever])[0]).toMatchObject({ source: "price_book", rate: { rateId: fiveLever.rateId } });
  });

  it("a closer name blocks a labour match in any unit; an equally close one only in the same unit", () => {
    const day = rate({ kind: "labour", name: "Plastering day", trade: "Plastering", unit: "day" });
    const ceiling = rate({ name: "Plastering ceiling", trade: "Plastering", unit: "m²" });
    const work = line({ description: "Plastering the ceiling", trade: "Plastering", unit: "days", quantity: "2" });
    expect(priceFromBook([work], [day, { ...ceiling, unit: "day" }])[0]).toMatchObject({ source: "needs_price", reason: "no_rate" });
    expect(priceFromBook([work], [day, ceiling])[0]).toMatchObject({ source: "needs_price", reason: "no_rate" });
    expect(priceFromBook([work], [day, { ...ceiling, name: "Plastering", unit: "day" }])[0]).toMatchObject({ source: "needs_price", reason: "no_rate" });
    expect(priceFromBook([work], [day, { ...ceiling, name: "Plastering", unit: "m²" }])[0]).toMatchObject({ source: "price_book", rate: { rateId: day.rateId } });
  });

  it("fencing including panels in days never takes the labour day rate when a per-metre panels rate names it more closely", () => {
    const labour = rate({ kind: "labour", name: "Fencing day", trade: "Groundworks", unit: "day", pencePerUnit: 20_000 });
    const panels = rate({ name: "Fencing including panels", trade: "Groundworks", unit: "m" });
    const work = line({ description: "Fencing including panels", trade: "Groundworks", unit: "days", quantity: "2" });
    expect(priceFromBook([work], [labour, panels])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
  });
});

describe("V2-Q92 price book", () => {
  it("a price the builder said always wins over the book", () => {
    expect(priceFromBook([line({ unitPricePence: 7_000 })], [rate()])).toEqual([{ source: "said", unitPricePence: 7_000 }]);
    expect(priceFromBook([line({ unitPricePence: 0 })], [rate()])).toEqual([{ source: "said", unitPricePence: 0 }]);
  });

  it("an item rate prices a line whose words name it, with or without a unit", () => {
    const socket = rate();
    for (const unit of ["socket", "sockets", "each", null]) {
      expect(priceFromBook([line({ unit })], [socket])).toEqual([{ source: "price_book", unitPricePence: 6_500,
        rate: { rateId: socket.rateId, revision: 1, name: "Double socket" } }]);
    }
  });

  it("labour prices a line of its trade measured in days or hours", () => {
    const day = rate({ kind: "labour", name: "Plastering day", trade: "Plastering", unit: "day", pencePerUnit: 22_000 });
    const hour = rate({ kind: "labour", name: "Plastering hourly rate", trade: "Plastering", unit: "hour", pencePerUnit: 3_000 });
    const priced = priceFromBook([
      line({ description: "Plastering the kitchen ceiling", trade: "Plastering", unit: "days" }),
      line({ description: "Plastering patch in the hall", trade: "Plastering", unit: "hrs" }),
      line({ description: "Plastering the kitchen ceiling", trade: "Plastering", unit: "m²" }),
    ], [day, hour]);
    expect(priced.map(item => item.unitPricePence)).toEqual([22_000, 3_000, null]);
  });

  it("labour needs its name in the line, not just the trade and unit (plan check P2)", () => {
    const bricklayer = rate({ kind: "labour", name: "Bricklayer", trade: "Brickwork", unit: "day", pencePerUnit: 25_000 });
    expect(priceFromBook([line({ description: "Hire mixer", trade: "Brickwork", unit: "days" })], [bricklayer]))
      .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    expect(priceFromBook([line({ description: "Bricklayer to rebuild the garden wall", trade: "Brickwork", unit: "days" })],
      [bricklayer])[0]).toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 25_000 }));
  });

  it("an item prices a line that is its lead, a count and its name, and nothing else (desktop review on #1149)", () => {
    const door = rate({ name: "Door", trade: "Carpentry", pencePerUnit: 9_000 });
    for (const description of ["Hang two doors", "Doors", "Supply and fit 3 doors", "Fit doors."]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 9_000 }));
    }
    // Places, parts, other work and checks are left for the builder: a place can hide a second item or other work.
    for (const description of ["Fit a new door handle", "Door lining in the hall", "Replace the door frame", "Hang two doors in the hall",
      "Door 2 to the loft", "Fit a door check", "Remove and refit a door", "Hang a pair of doors"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door])[0])
        .toEqual(expect.objectContaining({ source: "needs_price", unitPricePence: null }));
    }
  });

  it("a name of several words is matched word for word", () => {
    const screws = rate({ name: "Box of screws", trade: "Carpentry", unit: "box", pencePerUnit: 800 });
    expect(priceFromBook([line({ description: "Two boxes of screws", trade: "Carpentry", unit: "boxes" })], [screws])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 800 }));
    for (const description of ["Box of the screws", "Box out the pipes, then screws"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: "boxes" })], [screws])[0])
        .toEqual(expect.objectContaining({ source: "needs_price" }));
    }
  });

  it("a line that joins anything after its lead is never priced from one rate (Codex P2 on #1129, desktop review on #1149)", () => {
    const socket = rate();
    for (const description of ["Fit double sockets and single sockets", "Fit double sockets plus a fused spur",
      "Fit double sockets, then skirting", "Fit double sockets & switches", "Double sockets + switches",
      "Fit double sockets, single sockets", "Fit double sockets; two USB points", "Fit double sockets,2 switches",
      "Fit double sockets and outside lights", "Supply the wire and fit six double sockets", "Supply double sockets and wire",
      "Chase, wire and fit double sockets", "Fit double sockets, then test", "Test and commission double sockets"]) {
      expect(priceFromBook([line({ description })], [socket]))
        .toEqual([{ source: "needs_price", unitPricePence: null, reason: "several_items" }]);
    }
    expect(priceFromBook([line({ description: "Fit double sockets and single sockets", unitPricePence: 9_000 })], [socket]))
      .toEqual([{ source: "said", unitPricePence: 9_000 }]);
    const labourer = rate({ kind: "labour", name: "Labourer day", trade: "Brickwork", unit: "day", pencePerUnit: 15_000 });
    const plumber = rate({ kind: "labour", name: "Plumber day", trade: "Plumbing", unit: "day", pencePerUnit: 20_000 });
    expect(priceFromBook([line({ description: "Hire a labourer and a drill", trade: "Brickwork", unit: "days" })], [labourer])[0])
      .toEqual(expect.objectContaining({ reason: "several_items" }));
    expect(priceFromBook([line({ description: "Plumber and fittings", trade: "Plumbing", unit: "days" })], [plumber])[0])
      .toEqual(expect.objectContaining({ reason: "several_items" }));
  });

  it("supplying and fitting one item still prices it (Q92-FIX)", () => {
    const socket = rate();
    for (const description of ["Supply and fit double sockets", "Supply & fit double sockets", "Install double sockets",
      "Fit 1,200 double sockets", "Fit thirteen double sockets", "Supply and install six double sockets"]) {
      expect(priceFromBook([line({ description })], [socket])[0]).toEqual(expect.objectContaining({ source: "price_book" }));
    }
  });

  it("other work, a rating or a size beyond the name leaves the line for the builder (Q92-FIX, desktop review on #1149)", () => {
    const socket = rate(), plain = rate({ name: "Socket", pencePerUnit: 5_000 });
    for (const description of ["Remove double sockets", "Move two double sockets", "Repair double sockets", "Take out double sockets",
      "Removing double sockets", "Stripped out double sockets", "Fit double sockets with USB", "Fit a double socket in the service cupboard",
      "Double sockets under the stairs to be removed", "Supply a mount and fit a TV"]) {
      expect(priceFromBook([line({ description })], [socket])[0]).toEqual(expect.objectContaining({ source: "needs_price", unitPricePence: null }));
    }
    for (const description of ["Supply and fit a 32 A socket", "Supply and fit 32A sockets"]) {
      expect(priceFromBook([line({ description })], [plain])[0]).toEqual(expect.objectContaining({ source: "needs_price" }));
    }
    const strip = rate({ name: "LED strip", pencePerUnit: 3_000 });
    expect(priceFromBook([line({ description: "Strip out LED strip", unit: null })], [strip])[0])
      .toEqual(expect.objectContaining({ source: "needs_price" }));
    expect(priceFromBook([line({ description: "Fit LED strip", unit: null })], [strip])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 3_000 }));
    const removal = rate({ name: "Remove radiator", trade: "Plumbing", pencePerUnit: 4_000 });
    expect(priceFromBook([line({ description: "Remove radiators", trade: "Plumbing", unit: null })], [removal])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 4_000 }));
  });

  it("a size names its own rate and never falls through to a plainer one (desktop review on #1149)", () => {
    const sized = rate({ name: "4 x 2 timber", trade: "Carpentry", unit: "m", pencePerUnit: 450 });
    const plain = rate({ name: "Timber", trade: "Carpentry", unit: "m", pencePerUnit: 300 });
    for (const description of ["Supply and fit 4 x 2 timber", "Supply and fit 4 × 2 timber", "Supply and fit 4x2 timber"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: "m" })], [plain, sized])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 450 }));
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: "m" })], [plain])[0])
        .toEqual(expect.objectContaining({ source: "needs_price" }));
    }
    expect(priceFromBook([line({ description: "Supply and fit timber", trade: "Carpentry", unit: "m" })], [plain, sized])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 300 }));
  });

  it("a material is a cost, so a line that also fits it needs a fitted-item rate (desktop review on #1149)", () => {
    const material = rate({ kind: "material", name: "Double socket", pencePerUnit: 1_500, markupBasisPoints: 2_000 });
    for (const description of ["Supply and fit double sockets", "Fit double sockets"]) {
      expect(priceFromBook([line({ description })], [material]))
        .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    }
    expect(priceFromBook([line({ description: "Supply six double sockets" })], [material])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 1_800 }));
    expect(priceFromBook([line({ description: "Supply and fit double sockets" })], [rate()])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 6_500 }));
    // Bare "supply" is the material, never the fitted item (desktop review on #1149).
    expect(priceFromBook([line({ description: "Supply six double sockets" })], [rate()])[0])
      .toEqual(expect.objectContaining({ source: "needs_price" }));
    expect(priceFromBook([line({ description: "Supply six double sockets" })], [rate(), material])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 1_800 }));
  });

  it("a labour rate never prices a line that supplies something, and a product code is not a plural (desktop review on #1149)", () => {
    const fencing = rate({ kind: "labour", name: "Fencing day", trade: "Carpentry", unit: "day", pencePerUnit: 20_000 });
    expect(priceFromBook([line({ description: "Supply and fit fencing", trade: "Carpentry", unit: "days" })], [fencing])[0])
      .toEqual(expect.objectContaining({ source: "needs_price" }));
    const panels = rate({ name: "Fencing including supply of panels", trade: "Carpentry", unit: "day", pencePerUnit: 45_000 });
    expect(priceFromBook([line({ description: "Fencing including supply of panels in the rear garden", trade: "Carpentry", unit: "days" })],
      [fencing, panels])[0]).toEqual(expect.objectContaining({ source: "needs_price" }));
    expect(priceFromBook([line({ description: "Fencing", trade: "Carpentry", unit: "days" })], [fencing])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 20_000 }));
    // A closer rate that fails its exact match never hands the line to a looser one (desktop review on #1149).
    const included = rate({ name: "Fencing including panels", trade: "Carpentry", unit: "day", pencePerUnit: 45_000 });
    expect(priceFromBook([line({ description: "Fencing including panels in the rear garden", trade: "Carpentry", unit: "days" })],
      [fencing, included])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    const fd30 = rate({ name: "FD30 fire door", trade: "Carpentry", pencePerUnit: 30_000 });
    const fd30s = rate({ name: "FD30S fire door", trade: "Carpentry", pencePerUnit: 34_000 });
    const doors = line({ description: "Supply and fit FD30S fire doors", trade: "Carpentry", unit: null });
    expect(priceFromBook([doors], [fd30])[0]).toEqual(expect.objectContaining({ source: "needs_price" }));
    expect(priceFromBook([doors], [fd30, fd30s])[0]).toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 34_000 }));
  });

  it("a count agrees with the name, so a number that is part of the name is never read as a count (Q92-FIX-2)", () => {
    const door = rate({ name: "Panel door", trade: "Carpentry", pencePerUnit: 12_000 });
    const lock = rate({ name: "Lever lock", trade: "Carpentry", pencePerUnit: 4_500 });
    for (const description of ["Fit 6 panel door", "Supply and fit 5 lever lock", "Fit one panel doors", "Hang 1 panel doors",
      "Fit two panel door"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door, lock])[0])
        .toEqual(expect.objectContaining({ source: "needs_price", reason: "no_rate" }));
    }
    for (const [description, pence] of [["Fit 3 panel doors", 12_000], ["Fit one panel door", 12_000], ["Hang 1 panel door", 12_000],
      ["Supply and fit six lever locks", 4_500], ["Fit lever locks", 4_500], ["Panel door", 12_000]] as const) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door, lock])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: pence }));
    }
  });

  it("when the line carries its quantity, a number in front of the name must be that quantity (Q93)", () => {
    const door = rate({ name: "Panel door", trade: "Carpentry", pencePerUnit: 12_000 });
    const socket = rate();
    const priced = (description: string, quantity: string | null, trade = "Carpentry") =>
      priceFromBook([line({ description, trade, unit: null, quantity })], [door, socket])[0];
    // "Fit 3 panel doors" said as one item is one three-panel door; with no quantity the count is not confirmed.
    for (const [description, quantity] of [["Fit 3 panel doors", "1"], ["Fit 3 panel doors", null], ["Fit three panel doors", "2"],
      ["Fit 3 panel doors", "3 doors"]] as const) {
      expect(priced(description, quantity)).toEqual(expect.objectContaining({ source: "needs_price", reason: "no_rate" }));
    }
    for (const [description, quantity] of [["Fit 3 panel doors", "3"], ["Fit three panel doors", "3"], ["Fit 3 panel doors", "3.00"],
      ["Panel door", null], ["Fit panel doors", "4"], ["Fit one panel door", "1"]] as const) {
      expect(priced(description, quantity)).toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 12_000 }));
    }
    expect(priced("Fit 1,200 double sockets", "1200", "Electrics")).toEqual(expect.objectContaining({ source: "price_book" }));
    // A caller that sends no quantity field keeps the plain rule.
    expect(priceFromBook([line({ description: "Fit 3 panel doors", trade: "Carpentry", unit: null })], [door])[0])
      .toEqual(expect.objectContaining({ source: "price_book" }));
  });

  it("a labour line's numbers must be its quantity when it carries one (desktop review on #1180)", () => {
    const day = rate({ kind: "labour", name: "Electrician day", unit: "day", pencePerUnit: 30_000 });
    const priced = (description: string, quantity?: string | null) =>
      priceFromBook([line({ description, unit: "days", ...(quantity === undefined ? {} : { quantity }) })], [day])[0];
    for (const [description, quantity] of [["3 electrician days", "1"], ["Three electrician days", null], ["Electrician for 2 days", "3"],
      ["1.5 electrician days", "1.5"], ["1.1 electrician days", "1"], ["2.2 electrician days", "2"], ["1/2 electrician day", "1"],
      ["Electrician 3days", "1"], ["Electrician x3 days", "1"], ["Electrician days x3", "1"],
      ["3x electrician days", "3"], ["Electrician half day", "1"], ["Electrician for a couple of days", "2"]] as const) {
      expect(priced(description, quantity)).toEqual(expect.objectContaining({ source: "needs_price", reason: "no_rate" }));
    }
    for (const [description, quantity] of [["3 electrician days", "3"], ["Three electrician days", "3"], ["Electrician days", "4"],
      ["Electrician days", null]] as const) {
      expect(priced(description, quantity)).toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 30_000 }));
    }
    // A caller that sends no quantity field keeps the plain rule.
    expect(priced("3 electrician days")).toEqual(expect.objectContaining({ source: "price_book" }));
  });

  it("labour never takes a line that an item in the same unit names just as closely but does not fit (Q92-FIX-2)", () => {
    const fitted = rate({ name: "Fencing", trade: "Groundworks", unit: "day", pencePerUnit: 45_000 });
    const labour = rate({ kind: "labour", name: "Fencing day", trade: "Groundworks", unit: "day", pencePerUnit: 20_000 });
    expect(priceFromBook([line({ description: "Fencing with materials", trade: "Groundworks", unit: "days" })], [fitted, labour])[0])
      .toEqual(expect.objectContaining({ source: "needs_price", reason: "no_rate" }));
    // An item in another unit is not the same work, so a plastering day still prices a day of plastering.
    const perM2 = rate({ name: "Plastering", trade: "Plastering", unit: "m2", pencePerUnit: 1_800 });
    const day = rate({ kind: "labour", name: "Plastering day", trade: "Plastering", unit: "day", pencePerUnit: 22_000 });
    expect(priceFromBook([line({ description: "Plastering the ceiling", trade: "Plastering", unit: "days" })], [perM2, day])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 22_000 }));
    expect(priceFromBook([line({ description: "Fencing", trade: "Groundworks", unit: "days" })], [fitted, labour])[0])
      .toEqual(expect.objectContaining({ source: "needs_price", reason: "two_rates_fit" }));
  });

  it("a material adds its markup once, rounded half-even to the penny", () => {
    const board = rate({ kind: "material", name: "Plasterboard sheet", trade: "Plastering", unit: "sheet", pencePerUnit: 1_099,
      markupBasisPoints: 1_500 });
    expect(sellPencePerUnit(board)).toBe(1_264); // 1,263.85 rounds up
    expect(sellPencePerUnit({ ...board, pencePerUnit: 10, markupBasisPoints: 500 })).toBe(10); // 10.5 ties to even
    expect(sellPencePerUnit({ ...board, pencePerUnit: 30, markupBasisPoints: 500 })).toBe(32); // 31.5 ties to even
    expect(priceFromBook([line({ description: "12 plasterboard sheets", trade: "Plastering", unit: "sheets" })], [board]))
      .toEqual([expect.objectContaining({ source: "price_book", unitPricePence: 1_264 })]);
  });

  it("never guesses: another trade, another unit or a missing word leaves the line needing a price", () => {
    const socket = rate();
    for (const unpriced of [line({ trade: "Plumbing" }), line({ unit: "m" }), line({ description: "Fit six single sockets" }),
      // A time or length unit is not the item's noun, even when the line also names the item (Codex P1 on #1129).
      line({ description: "Fit double sockets over two days", unit: "days" }),
      line({ description: "Fit double sockets along 5 m of wall", unit: "m" }),
      // A qualifier must sit with the item's own noun, not elsewhere in the line (Codex P2 on #1129).
      line({ description: "Fit single sockets in the double bedroom" }), line({ description: "Fit double gang sockets" }),
      line({ description: "Double-check the sockets" })]) {
      expect(priceFromBook([unpriced], [socket])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    }
    expect(priceFromBook([line()], [])).toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
  });

  it("the most specific rate wins, and a tie stays open rather than picking one", () => {
    const plain = rate({ name: "Socket", pencePerUnit: 5_000 });
    const double = rate({ name: "Double socket", pencePerUnit: 6_500 });
    expect(priceFromBook([line()], [plain, double])[0]).toEqual(expect.objectContaining({ unitPricePence: 6_500 }));
    const again = rate({ name: "Double socket", pencePerUnit: 6_000 });
    expect(priceFromBook([line()], [double, again]))
      .toEqual([{ source: "needs_price", unitPricePence: null, reason: "two_rates_fit" }]);
    const crew = [rate({ kind: "labour", name: "Electrician day", unit: "day" }), rate({ kind: "labour", name: "Electrician rate", unit: "day" })];
    expect(priceFromBook([line({ description: "Electrician to fit sockets", unit: "day" })], crew)[0])
      .toEqual(expect.objectContaining({ reason: "two_rates_fit" }));
  });

  it("refuses rates and prices that are not whole, bounded pence", () => {
    // 0p is refused too: a book rate never prices a line at £0.00 (plan check P2). A said £0 is still kept, above.
    for (const bad of [{ pencePerUnit: 0 }, { pencePerUnit: -1 }, { pencePerUnit: 1.5 }, { pencePerUnit: 10_000_001 }, { markupBasisPoints: 500 },
      { kind: "material" as const, markupBasisPoints: 50_001 }, { kind: "labour" as const, unit: "m²" }, { name: " " },
      { trade: "Gardening" as never }]) {
      expect(priceBookRateV1.safeParse(rate(bad)).success).toBe(false);
    }
    expect(() => priceFromBook([line()], [rate({ pencePerUnit: -5 })])).toThrow();
    expect(() => priceFromBook([line({ unitPricePence: -1 })], [])).toThrow(RangeError);
    expect(() => priceFromBook([{ ...line(), description: null as never }], [])).toThrow(RangeError);
    const once = rate();
    expect(() => priceFromBook([line()], [once, { ...once, revision: 2 }])).toThrow(RangeError);
  });
});
