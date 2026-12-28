import { describe, expect, it } from "vitest";
import { previewPriceList, pricePence, splitPriceList, PRICE_LIST_IMPORT_MAX_ROWS, type PriceListRow } from "./price-book-import.js";
import { priceFromBook } from "./price-book.js";

const none = { kind: null, trade: null } as const;
const ready = (rows: readonly PriceListRow[]) => rows.flatMap(row => row.status === "ready" ? [row.rate] : []);
const open = (rows: readonly PriceListRow[]) => rows.flatMap(row => row.status === "open" ? [{ line: row.line, reasons: row.reasons }] : []);
function rowsOf(text: string, defaults: Parameters<typeof previewPriceList>[1] = none, existing: Parameters<typeof previewPriceList>[2] = []) {
  const preview = previewPriceList(text, defaults, existing);
  if (!preview.ok) throw new Error(preview.problem);
  return preview.rows;
}

describe("V2-Q127 price list import: reading the list", () => {
  it("reads a CSV list with every column, to whole pence, and never rounds", () => {
    const rows = rowsOf([
      "Name,Kind,Trade,Unit,Price,Markup",
      "Double socket,item,Electrics,each,65,",
      "Plastering day,labour,Plastering,day,£240.00,",
      "Tile adhesive bag,material,Tiling,bag,10.99,15%",
      "\"Skim, per m2\",item,Plastering,m2,\"1,200.5\",",
    ].join("\n"));
    expect(ready(rows)).toEqual([
      { kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 },
      { kind: "labour", name: "Plastering day", trade: "Plastering", unit: "day", pencePerUnit: 24000, markupBasisPoints: 0 },
      { kind: "material", name: "Tile adhesive bag", trade: "Tiling", unit: "bag", pencePerUnit: 1099, markupBasisPoints: 1500 },
    ]);
    // A name with a comma in it could never price a quote line, so it stays open.
    expect(open(rows)).toEqual([{ line: 5, reasons: [expect.stringContaining("No quote line could get a price")] }]);
  });

  it("reads a list pasted from a spreadsheet (tabs), with the builder's choice of kind and trade for the whole list", () => {
    const rows = rowsOf("Description\tUnit\tCost (£)\nCopper pipe 15mm\tm\t4.20\nPlaster\tbag\t9.5 + VAT\n",
      { kind: "material", trade: "Plumbing" });
    expect(ready(rows)).toEqual([
      { kind: "material", name: "Copper pipe 15mm", trade: "Plumbing", unit: "m", pencePerUnit: 420, markupBasisPoints: 0 },
      { kind: "material", name: "Plaster", trade: "Plumbing", unit: "bag", pencePerUnit: 950, markupBasisPoints: 0 },
    ]);
  });

  it("uses the whole-list choice only where the list says nothing, never over what it says", () => {
    const rows = rowsOf("Name,Kind,Trade,Unit,Price\nDouble socket,,,each,65\nGas safety check,service,Plumbing,each,80\nRadiator valve,item,Heating,each,20",
      { kind: "item", trade: "Electrics" });
    expect(ready(rows)).toEqual([{ kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 }]);
    expect(open(rows)).toEqual([
      { line: 3, reasons: ["“service” is not labour, a fitted item or a material."] },
      { line: 4, reasons: ["“Heating” is not one of Complete Works' trades."] },
    ]);
  });

  it("leaves a row open when the list does not say its kind or trade and none was chosen", () => {
    const rows = rowsOf("Name,Unit,Price\nDouble socket,each,65");
    expect(open(rows)[0]!.reasons).toEqual([
      expect.stringContaining("does not say if this is labour"),
      expect.stringContaining("does not give a trade"),
    ]);
  });

  it.each([
    ["£65 inc VAT"], ["65-80"], ["POA"], ["about 65"], ["-65"], ["65.505"], ["€65"], ["$65"], ["65p"], ["1,20"], ["12,00.00"],
    ["sixty five"], ["65 each"], ["65/day"], ["£65 + £10"],
  ])("never reads %j as a price", cell => {
    expect(pricePence(cell)).toBeNull();
    const rows = rowsOf(`Name,Kind,Trade,Unit,Price\nDouble socket,item,Electrics,each,"${cell}"`);
    expect(ready(rows)).toEqual([]);
    expect(open(rows)[0]!.reasons).toEqual([expect.stringContaining("is not one plain price before VAT")]);
  });

  it.each([["65", 6500], ["65.5", 6550], ["£ 65.05", 6505], ["1,234,567.89", 123456789], ["12 ex VAT", 1200], ["12 excl. VAT", 1200],
    ["12+VAT", 1200], ["12 plus VAT", 1200]])("reads %j as %i pence", (cell, pence) => {
    expect(pricePence(cell)).toBe(pence);
  });

  it("refuses zero, too much, a markup on anything but a material, and a labour rate not by the day or hour", () => {
    const rows = rowsOf([
      "Name,Kind,Trade,Unit,Price,Markup",
      "Double socket,item,Electrics,each,0,",
      "Double socket,item,Electrics,each,100000.01,",
      "Double socket,item,Electrics,each,65,10",
      "Electrician,labour,Electrics,m2,240,",
      "Plaster,material,Plastering,bag,9,1000",
      "Plaster,material,Plastering,bag,9,ten",
    ].join("\n"));
    expect(ready(rows)).toEqual([]);
    expect(open(rows).map(row => row.reasons)).toEqual([
      ["A price must be more than £0.00."], ["A price can be at most £100,000 a unit."], ["Only a material has a markup."],
      ["Labour is priced by the day or the hour."], ["“1000” is not a markup from 0 to 500%."], ["“ten” is not a markup from 0 to 500%."],
    ]);
  });

  it("reads per-day and hourly labour units as the price book does, and keeps other units as written", () => {
    const rows = rowsOf("Name,Kind,Trade,Unit,Price\nElectrician day,labour,Electrics,per day,240\nLabourer,labour,Other,/hr,18.50\nSkim,item,Plastering,M2,12");
    expect(ready(rows).map(rate => rate.unit)).toEqual(["day", "hour", "m2"]);
  });

  it("leaves out a row already in the book, and every copy of a row the list gives twice", () => {
    const rows = rowsOf("Name,Kind,Trade,Unit,Price\nDouble sockets,item,Electrics,each,70\nCopper pipe,material,Plumbing,m,4\ncopper  PIPE,material,Plumbing,metres,4.5\nSkim,item,Plastering,m2,12",
      none, [{ kind: "item", trade: "Electrics", unit: "each", name: "Double socket" }]);
    expect(ready(rows).map(rate => rate.name)).toEqual(["Skim"]);
    expect(open(rows).map(row => [row.line, row.reasons[0]!.slice(0, 30)])).toEqual([
      [2, "This price is already in your "], [3, "The list gives this price more"], [4, "The list gives this price more"]]);
  });

  it("keeps formulas, missing values and stray cells open", () => {
    const rows = rowsOf("Name,Kind,Trade,Unit,Price\n=HYPERLINK(\"x\"),item,Electrics,each,65\n,item,Electrics,each,65\nSocket,item,Electrics,,65\nSocket,item,Electrics,each,\nSocket,item,Electrics,each,65,extra");
    expect(ready(rows)).toEqual([]);
    expect(open(rows).map(row => row.reasons)).toEqual([["The name starts like a spreadsheet formula."], ["No name."],
      ["No unit, such as each, m2 or day."], ["No price."], [expect.stringContaining("different number of cells from the headings")]]);
  });

  it("never saves a price split by an unquoted thousands comma, even where the extra cell is blank (pre-review P1)", () => {
    for (const text of ["Name,Price,Unit,Notes\nDouble socket,£1,200.50,each", "Name,Price,Unit\nDouble socket,£1,200.50,",
      "Name,Kind,Trade,Price,Unit\nDouble socket,item,Electrics,£1,200.50", "Name,Price,Unit\nDouble socket,65,each,"]) {
      const rows = rowsOf(text, { kind: "item", trade: "Electrics" });
      expect(ready(rows)).toEqual([]);
      expect(open(rows)[0]!.reasons.join(" ")).toMatch(/different number of cells|is a number, not a unit/u);
    }
    // Quoted, it is read whole.
    expect(ready(rowsOf("Name,Price,Unit\nDouble socket,\"£1,200.50\",each", { kind: "item", trade: "Electrics" }))
      .map(rate => rate.pencePerUnit)).toEqual([120050]);
  });

  it("never trusts a split price when the split cell lines up with an ignored or markup column (pre-review re-check P1)", () => {
    const item = { kind: "item" as const, trade: "Electrics" as const };
    expect(ready(rowsOf("Name,Unit,Price,Code\nDouble socket,each,£1,200.50", item))).toEqual([]);
    const notes = rowsOf("Name,Unit,Price,Notes\nDouble socket,each,65\nSpur,each,£1,200", item);
    expect(ready(notes)).toEqual([]);
    expect(open(notes)[1]!.reasons.join(" ")).toMatch(/split at a comma/u);
    expect(ready(rowsOf("Name,Unit,Price,Markup\nCopper pipe,m,£1,200", { kind: "material", trade: "Plumbing" }))).toEqual([]);
    // The mirror: the split leaves "200" in the price and "1" in the cell before it.
    const mirror = rowsOf("Name,Notes,Price,Unit\nSocket,1,200,each\nSwitch,£1,200.50,each\nSpur,2 gang,200,each", item);
    expect(open(mirror).map(row => row.line)).toEqual([2, 3]);
    expect(ready(mirror).map(rate => rate.pencePerUnit)).toEqual([20000]);
    // A tab list has no thousands split, and a quoted price reads whole.
    expect(ready(rowsOf("Name\tUnit\tPrice\tCode\nDouble socket\teach\t£1,200.50\t123", item)).map(rate => rate.pencePerUnit)).toEqual([120050]);
    expect(ready(rowsOf("Name,Unit,Price,Code\nDouble socket,each,\"£1,200.50\",A12", item)).map(rate => rate.pencePerUnit)).toEqual([120050]);
  });

  it("refuses a unit that is only a number", () => {
    for (const unit of ["200.50", "100", "£5", "12,5", "10%"]) {
      const rows = rowsOf(`Name,Kind,Trade,Unit,Price\nDouble socket,item,Electrics,"${unit}",65`);
      expect(open(rows)[0]!.reasons).toEqual([expect.stringContaining("is a number, not a unit")]);
    }
  });

  it("never reads a comma in a semicolon list's price, where it may be the decimal point", () => {
    const rows = rowsOf("Name;Kind;Trade;Unit;Price\nDouble socket;item;Electrics;each;1,250\nSwitch;item;Electrics;each;12.50");
    expect(ready(rows).map(rate => rate.pencePerUnit)).toEqual([1250]);
    expect(open(rows)[0]!.reasons).toEqual([expect.stringContaining("could be a decimal point")]);
  });

  it("refuses a list it cannot read safely as a whole, saying why", () => {
    const problem = (text: string) => { const preview = previewPriceList(text, none); return preview.ok ? "ok" : preview.problem; };
    expect(problem("  \n \n")).toBe("empty");
    expect(problem("Unit,Price\neach,65")).toBe("no_name_column");
    expect(problem("Name,Unit\nSocket,each")).toBe("no_price_column");
    expect(problem("Name,Price,Cost\nSocket,65,40")).toBe("two_columns_for_one_field");
    expect(problem("Name,Price (inc VAT)\nSocket,78")).toBe("price_includes_vat");
    expect(problem("Name,Gross price\nSocket,78")).toBe("price_includes_vat");
    expect(problem("Name,Price,VAT\nSocket,78,inc")).toBe("vat_column");
    expect(problem("Name,Price,VAT (20%)\nSocket,78,")).toBe("vat_column");
    expect(problem("Name,Price\n\"Socket,65")).toBe("unclosed_quote");
    expect(problem(`Name,Price\n${"Socket,65\n".repeat(PRICE_LIST_IMPORT_MAX_ROWS + 1)}`)).toBe("too_many_rows");
    expect(problem("x".repeat(200_001))).toBe("too_long");
  });

  it("splits quoted cells with line breaks and doubled quotes, and gives each row the line it starts on", () => {
    expect(splitPriceList("a,b\r\n\"x\ny\",\"say \"\"hi\"\"\"\n\nlast,1")).toEqual([
      { line: 1, cells: ["a", "b"] }, { line: 2, cells: ["x\ny", "say \"hi\""] }, { line: 5, cells: ["last", "1"] }]);
  });

  it("every ready rate is one the price book accepts and that prices its own plain quote line", () => {
    const rows = rowsOf("Name,Kind,Trade,Unit,Price,Markup\nDouble socket,item,Electrics,each,65,\nPlaster,material,Plastering,bag,9,20\nTiling day,labour,Tiling,days,200,");
    const rates = ready(rows).map((rate, i) => ({ rateId: `00000000-0000-4000-8000-00000000000${i}`, revision: 1, ...rate }));
    expect(priceFromBook([
      { description: "Fit double socket", unit: "each", trade: "Electrics", unitPricePence: null },
      { description: "Supply plaster", unit: "bag", trade: "Plastering", unitPricePence: null },
      { description: "Tiling the bathroom", unit: "days", trade: "Tiling", unitPricePence: null },
    ], rates).map(line => line.unitPricePence)).toEqual([6500, 1080, 20000]);
  });
});

describe("V2-Q127 follow-up (second pre-review P2s on #1335)", () => {
  const problem = (text: string) => { const p = previewPriceList(text, { kind: "material", trade: "Plumbing" }); return p.ok ? "ok" : p.problem; };
  it("refuses a price or markup heading whose note changes what the numbers mean", () => {
    for (const heading of ["Price (p)", "Price (pence)", "Price (per 100)", "Price (EUR)", "Price €", "Cost ($)", "Rate (per pack of 10)"])
      expect(problem(`Name,Unit,${heading}\nCopper pipe,m,6500`), heading).toBe("heading_note");
    for (const heading of ["Markup (£)", "Markup £", "Markup (per unit)"])
      expect(problem(`Name,Unit,Price,${heading}\nCopper pipe,m,4.20,5`), heading).toBe("heading_note");
  });
  it("still reads the plain notes: (£), (ex VAT), (net), (each), (%)", () => {
    for (const heading of ["Price (£)", "Cost (£)", "Price (ex VAT)", "Price (£ ex VAT)", "Price (net)", "Price (each)"])
      expect(problem(`Name,Unit,${heading}\nCopper pipe,m,4.20`), heading).toBe("ok");
    expect(ready(rowsOf("Name,Unit,Price (£),Markup (%)\nCopper pipe,m,4.20,15", { kind: "material", trade: "Plumbing" }))[0]?.markupBasisPoints).toBe(1500);
  });
  it("asks about a markup under 1 with no % sign, never reading 0.2 as 0.2% or 20%", () => {
    const rows = rowsOf("Name,Unit,Price,Markup\nCopper pipe,m,4.20,0.2\nFlux,tin,6,0.2%\nSolder,reel,9,20\nTape,roll,1,0", { kind: "material", trade: "Plumbing" });
    expect(open(rows)).toEqual([{ line: 2, reasons: ["“0.2” could mean 0.2% or 20%. Write it with a % sign."] }]);
    expect(ready(rows).map(rate => [rate.name, rate.markupBasisPoints])).toEqual([["Flux", 20], ["Solder", 2000], ["Tape", 0]]);
  });
  it("reads a very long heading line quickly and still finds VAT in it", () => {
    const long = "Price " + "with words ".repeat(18_000);
    const started = performance.now();
    expect(problem(`Name,Unit,${long}\nCopper pipe,m,4.20`)).toBe("no_price_column"); // read once, not a price heading
    expect(problem(`Name,Unit,${long} vat\nCopper pipe,m,4.20`)).toBe("price_includes_vat");
    expect(performance.now() - started).toBeLessThan(500);
    expect(problem("Name,Unit,Price inc VAT\nCopper pipe,m,4.20")).toBe("price_includes_vat");
    expect(problem("Name,Unit,Price VAT included\nCopper pipe,m,4.20")).toBe("price_includes_vat");
    expect(problem("Name,Unit,Gross cost\nCopper pipe,m,4.20")).toBe("price_includes_vat");
    expect(problem("Name,Unit,Price ex VAT\nCopper pipe,m,4.20")).toBe("ok");
  });
});
