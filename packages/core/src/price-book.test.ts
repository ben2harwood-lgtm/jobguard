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

  it("an item prices a line that is its name and nothing else: Door prices doors, not a door handle (plan check P2)", () => {
    const door = rate({ name: "Door", trade: "Carpentry", pencePerUnit: 9_000 });
    for (const description of ["Hang two doors", "Supply and hang 3 doors", "Doors", "Hang a pair of doors"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 9_000 }));
    }
    // A place is left for the builder too (desktop review on #1149: a place can hide a second item or other work).
    for (const description of ["Fit a new door handle", "Door lining in the hall", "Replace the door frame", "Hang two doors in the hall",
      "Door 2 to the loft"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door]))
        .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    }
  });

  it("a name of several words is one phrase, with only filler words inside it", () => {
    const screws = rate({ name: "Box of screws", trade: "Carpentry", unit: "box", pencePerUnit: 800 });
    for (const description of ["Two boxes of screws", "Box of the screws"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: "boxes" })], [screws])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 800 }));
    }
    expect(priceFromBook([line({ description: "Box out the pipes, then screws", trade: "Carpentry", unit: "boxes" })], [screws])[0])
      .toEqual(expect.objectContaining({ source: "needs_price" }));
  });

  it("a line that names several items is never priced from one rate (Codex P2 on #1129)", () => {
    const socket = rate();
    for (const description of ["Fit double sockets and single sockets", "Fit double sockets plus a fused spur",
      "Fit double sockets, then skirting", "Fit double sockets & switches", "Double sockets + switches",
      "Fit double sockets, single sockets", "Fit double sockets; two USB points", "Fit double sockets,2 switches",
      "Hang doors, for the loft", "Fit double sockets and outside lights"]) {
      expect(priceFromBook([line({ description })], [socket]))
        .toEqual([{ source: "needs_price", unitPricePence: null, reason: "several_items" }]);
    }
    expect(priceFromBook([line({ description: "Fit double sockets and single sockets", unitPricePence: 9_000 })], [socket]))
      .toEqual([{ source: "said", unitPricePence: 9_000 }]);
  });

  it("supplying and fitting one item still prices it: supply and fit (Q92-FIX)", () => {
    const socket = rate();
    for (const description of ["Supply and fit double sockets", "Supply & fit double sockets", "Install double sockets",
      "Fit 1,200 double sockets", "Supplied and fitted double sockets", "Fit thirteen double sockets", "Supply and fit new double sockets"]) {
      expect(priceFromBook([line({ description })], [socket])[0]).toEqual(expect.objectContaining({ source: "price_book" }));
    }
  });

  it("other work beside the fit, even preparing or testing, leaves the line for the builder (desktop review on #1149)", () => {
    const socket = rate(), door = rate({ name: "Door", trade: "Carpentry", pencePerUnit: 9_000 });
    for (const description of ["Chase, wire and fit double sockets", "Cut and fit double sockets", "Fit double sockets, then test",
      "Install and connect double sockets", "Supply the wire and fit six double sockets"]) {
      expect(priceFromBook([line({ description })], [socket])[0]).toEqual(expect.objectContaining({ source: "needs_price" }));
    }
    for (const description of ["Fit a door check", "Fit a door, then check"]) {
      expect(priceFromBook([line({ description, trade: "Carpentry", unit: null })], [door])[0])
        .toEqual(expect.objectContaining({ source: "needs_price" }));
    }
    const labourer = rate({ kind: "labour", name: "Labourer day", trade: "Brickwork", unit: "day", pencePerUnit: 15_000 });
    expect(priceFromBook([line({ description: "Hire a labourer and a drill", trade: "Brickwork", unit: "days" })], [labourer]))
      .toEqual([{ source: "needs_price", unitPricePence: null, reason: "several_items" }]);
  });

  it("a full name is matched before its numbers are read as a quantity (desktop review on #1149)", () => {
    const sized = rate({ kind: "material", name: "4 x 2 timber", trade: "Carpentry", unit: "m", pencePerUnit: 450 });
    const plain = rate({ kind: "material", name: "Timber", trade: "Carpentry", unit: "m", pencePerUnit: 300 });
    expect(priceFromBook([line({ description: "Supply 4 x 2 timber", trade: "Carpentry", unit: "m" })], [plain, sized])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 450 }));
    expect(priceFromBook([line({ description: "Supply 12 timber", trade: "Carpentry", unit: "m" })], [plain, sized])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 300 }));
  });

  it("work that is not fitting never takes a fitted price, unless the rate names that work (Q92-FIX)", () => {
    const socket = rate(), door = rate({ name: "Door", trade: "Carpentry", pencePerUnit: 9_000 });
    for (const description of ["Remove double sockets", "Move two double sockets", "Repair double sockets", "Take out double sockets",
      "Removing double sockets", "Removed double sockets", "Stripped out double sockets", "Moving two double sockets", "Took out double sockets",
      // Desktop review on #1149: a second thing after the item, or testing alone, is not the fitted item.
      "Supply double sockets and wire", "Supply wire and double sockets", "Fit wire and double sockets",
      "Test and commission double sockets", "Fit double sockets with USB", "Fit a double socket in the service cupboard",
      "Fit double sockets, upstairs", "Double sockets under the stairs to be removed"]) {
      expect(priceFromBook([line({ description })], [socket])[0]).toEqual(expect.objectContaining({ source: "needs_price", unitPricePence: null }));
    }
    expect(priceFromBook([line({ description: "Remove and refit a door", trade: "Carpentry", unit: null })], [door]))
      .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    const strip = rate({ name: "LED strip", pencePerUnit: 3_000 });
    expect(priceFromBook([line({ description: "Strip out LED strip", unit: null })], [strip]))
      .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    expect(priceFromBook([line({ description: "Fit LED strip", unit: null })], [strip])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 3_000 }));
    const removal = rate({ name: "Remove radiator", trade: "Plumbing", pencePerUnit: 4_000 });
    for (const description of ["Remove the radiators"]) { // "Removing the radiators" is LATER (desktop review P2)
      expect(priceFromBook([line({ description, trade: "Plumbing", unit: null })], [removal])[0])
        .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 4_000 }));
    }
  });

  it("a material adds its markup once, rounded half-even to the penny", () => {
    const board = rate({ kind: "material", name: "Plasterboard sheet", trade: "Plastering", unit: "sheet", pencePerUnit: 1_099,
      markupBasisPoints: 1_500 });
    expect(sellPencePerUnit(board)).toBe(1_264); // 1,263.85 rounds up
    expect(sellPencePerUnit({ ...board, pencePerUnit: 10, markupBasisPoints: 500 })).toBe(10); // 10.5 ties to even
    expect(sellPencePerUnit({ ...board, pencePerUnit: 30, markupBasisPoints: 500 })).toBe(32); // 31.5 ties to even
    expect(priceFromBook([line({ description: "12 plasterboard sheets", trade: "Plastering", unit: "sheets" })], [board]))
      .toEqual([expect.objectContaining({ source: "price_book", unitPricePence: 1_264 })]);
    const plain = { ...board, name: "Plasterboard" };
    expect(priceFromBook([line({ description: "Six sheets of plasterboard", trade: "Plastering", unit: "sheets" })], [plain]))
      .toEqual([expect.objectContaining({ source: "price_book", unitPricePence: 1_264 })]);
  });

  it("a material is a cost, so a line that also fits it needs a fitted-item rate (desktop review on #1149)", () => {
    const material = rate({ kind: "material", name: "Double socket", pencePerUnit: 1_500, markupBasisPoints: 2_000 });
    for (const description of ["Supply and fit double sockets", "Fit double sockets", "Fit double sockets, then test"]) {
      expect(priceFromBook([line({ description })], [material]))
        .toEqual([{ source: "needs_price", unitPricePence: null, reason: "no_rate" }]);
    }
    expect(priceFromBook([line({ description: "Supply six double sockets" })], [material])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 1_800 }));
    expect(priceFromBook([line({ description: "Supply and fit double sockets" })], [rate()])[0])
      .toEqual(expect.objectContaining({ source: "price_book", unitPricePence: 6_500 }));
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
