import { describe, expect, it } from "vitest";
import { QUOTE_EXCLUSION_MAX, QUOTE_PDF_LAYOUT, QUOTE_PDF_ROW_POINTS, quotePdfRowWidth, assertNoRoomTotalPriceWording, customerQuoteDocument, quoteDocumentV1, quotePdfText, renderQuotePdf, roomTotalPriceWording, roomTotals, statesPrice } from "./quote-document.js";
import { sha256 } from "./evidence-pack.js";
import { attachCancellationKit } from "./cancellation-kit.js";

// V2-SQ-E: the quote laid out by room. A document without sections must stay byte-identical.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base = (count = 2) => ({ schemaVersion: "quote-document.v1" as const, documentVersion: 2, reference: "Q-0002", quoteRevisionId: id(1), currency: "GBP" as const,
 issuer: { name: "A Builder Ltd", address: ["1 Trade Road", "London"], email: "builder@example.test" },
 customer: { name: "Synthetic Customer", address: ["14 King Street", "London"], email: "customer@example.test" },
 lines: Array.from({ length: count }, (_, i) => ({ scopeItemId: id(i + 10), description: `Line ${i + 1} ${"long description ".repeat(12)}`, quantity: "1", unit: "item", netPence: 10000 })),
 exclusions: ["Appliances supplied by customer"], qualifications: ["Subject to clear site access"], subtotalPence: count * 10000, discountPence: 0, netPence: count * 10000, taxPence: count * 2000, totalPence: count * 12000 });
// The same fixture as cancellation-kit.test.ts, copied so this file does not re-run that suite.
const cancellationQuoteFixture = () => ({ schemaVersion: "quote-document.v1" as const, documentVersion: 1, reference: "Q-PRACTICE", quoteRevisionId: "10000000-0000-4000-8000-000000000001", currency: "GBP" as const,
 issuer: { name: "Fictional Builder", address: ["Fictional site"], email: "builder@example.invalid" },
 customer: { name: "Fictional Customer", address: ["Fictional site"], email: "customer@example.invalid" },
 lines: [{ scopeItemId: "10000000-0000-4000-8000-000000000001", description: "Fictional work", quantity: "1", unit: "item", netPence: 1000 }],
 exclusions: [], qualifications: [], subtotalPence: 1000, discountPence: 0, netPence: 1000, taxPence: 200, totalPence: 1200 });
// Hashes taken from the base (SQ-D @ 5f040a8a3) before this change.
const KIT_HASH = "bf89f2258e0b20b488c6d512cc0d7f8c0e1573169f7293be57aa99ee4e530a60", MULTIPAGE_HASH = "3c9ad2140e13d27001096d4c7cfc315f8d915db30bbb1d1e27bf971bc3016313";
const pdfHash = (raw: unknown) => sha256(new TextDecoder().decode(renderQuotePdf(quoteDocumentV1.parse(raw))));
const three = () => {
 const lines = [["Strip out bathroom", 50000], ["Tile bathroom walls", 80000], ["Fit kitchen worktop", 45000], ["Paint hallway", 30000], ["Fit hallway skirting", 12000]].map(([description, netPence], i) => ({ scopeItemId: id(i + 20), description: String(description), quantity: "1", unit: "job", netPence: Number(netPence) }));
 const subtotal = lines.reduce((sum, line) => sum + line.netPence, 0);
 return { ...base(), lines, subtotalPence: subtotal, netPence: subtotal, taxPence: subtotal / 5, totalPence: subtotal * 1.2,
  sections: [{ name: "Bathroom", mode: "room_total" as const, scopeItemIds: [id(20), id(21)] }, { name: "Kitchen", mode: "itemised" as const, scopeItemIds: [id(22)] }, { name: "Hallway", mode: "itemised" as const, scopeItemIds: [id(23), id(24)] }] };
};

describe("V2-SQ-E quote laid out by room", () => {
 it("keeps documents without sections byte-identical (pinned hashes, including the cancellation kit)", () => {
  expect(pdfHash(cancellationQuoteFixture())).toBe("ed88cfc92e647dd532fbfc9bd450b22238ff972d69ef3947b5a2933a062a52c4");
  expect(pdfHash(attachCancellationKit(cancellationQuoteFixture(), "synthetic_demo"))).toBe(KIT_HASH);
  expect(pdfHash(base(60))).toBe(MULTIPAGE_HASH);
  expect(quoteDocumentV1.parse(base())).not.toHaveProperty("sections");
 });
 it("prints room headings, itemised prices, and one figure for a room-total room", () => {
  const text = quotePdfText(three());
  expect(text.filter(row => row.startsWith("ROOM: "))).toEqual(["ROOM: Bathroom", "ROOM: Kitchen", "ROOM: Hallway"]);
  expect(text).toContain("1. Strip out bathroom | 1 job");
  expect(text).toContain("2. Tile bathroom walls | 1 job");
  expect(text.some(row => row.includes("Strip out bathroom") && row.includes("GBP"))).toBe(false);
  expect(text).toContain("Room total GBP 1300.00");
  expect(text).toContain("3. Fit kitchen worktop | 1 job | GBP 450.00");
  expect(text.indexOf("ROOM: Hallway")).toBeLessThan(text.indexOf("EXCLUSIONS"));
  expect(text.slice(-5)).toEqual(["Subtotal GBP 2170.00", "Discount GBP 0.00", "Net GBP 2170.00", "VAT GBP 434.00", "TOTAL GBP 2604.00"]);
 });
 it("covers the layout in the PDF hash", () => {
  const doc = three(), changed = { ...doc, sections: doc.sections.map(s => s.name === "Bathroom" ? { ...s, mode: "itemised" as const } : s) };
  expect(pdfHash(doc)).not.toBe(pdfHash(changed));
  expect(pdfHash(doc)).toBe(pdfHash(three()));
 });
 it("refuses a line in no room, in two rooms, a line the quote does not include, an empty room and duplicate or untrimmed names", () => {
  const doc = three(), bad = (sections: unknown) => quoteDocumentV1.safeParse({ ...doc, sections }).success;
  expect(bad(doc.sections)).toBe(true);
  expect(bad(doc.sections.slice(1))).toBe(false);
  expect(bad([...doc.sections, { name: "Landing", mode: "itemised", scopeItemIds: [id(20)] }])).toBe(false);
  expect(bad([...doc.sections, { name: "Garden", mode: "itemised", scopeItemIds: [id(99)] }])).toBe(false);
  expect(bad([...doc.sections, { name: "Garden", mode: "itemised", scopeItemIds: [] }])).toBe(false);
  expect(bad([...doc.sections.slice(0, 2), { ...doc.sections[2], name: "Kitchen" }])).toBe(false);
  expect(bad([...doc.sections.slice(0, 2), { ...doc.sections[2], name: " Hallway" }])).toBe(false);
  expect(bad([...doc.sections.slice(0, 2), { ...doc.sections[2], name: "" }])).toBe(false);
  expect(bad([])).toBe(false);
 });
 it("sums the room figures to the subtotal for random line sets", () => {
  let seed = 7; const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let run = 0; run < 200; run++) {
   const count = 1 + next() % 12, rooms = 1 + next() % Math.min(count, 4);
   const lines = Array.from({ length: count }, (_, i) => ({ scopeItemId: id(100 + i), description: `Item ${i}`, quantity: "1", unit: "item", netPence: next() % 500000 }));
   const subtotal = lines.reduce((sum, line) => sum + line.netPence, 0);
   const sections = Array.from({ length: rooms }, (_, r) => ({ name: `Room ${r}`, mode: next() % 2 ? "itemised" as const : "room_total" as const, scopeItemIds: lines.filter((_, i) => i % rooms === r).map(line => line.scopeItemId) }));
   const doc = quoteDocumentV1.parse({ ...base(), lines, sections, subtotalPence: subtotal, netPence: subtotal, taxPence: 0, totalPence: subtotal });
   expect(roomTotals(doc).reduce((sum, room) => sum + room.totalPence, 0)).toBe(doc.subtotalPence);
  }
 });
 it("returns no rooms for a document without sections", () => expect(roomTotals(quoteDocumentV1.parse(base()))).toEqual([]));
});

describe("#1132 review: the customer's copy of a room-total quote", () => {
 it("carries each one-total room's total and no price for its lines; itemised rooms and plain quotes are unchanged", () => {
  const doc = quoteDocumentV1.parse({ ...base(3), lines: base(3).lines.map((line, i) => ({ ...line, netPence: [10000, 30000, 5000][i]! })), subtotalPence: 45000, netPence: 45000, taxPence: 9000, totalPence: 54000,
   sections: [{ name: "Bathroom", mode: "room_total", scopeItemIds: [id(10), id(11)] }, { name: "Hall", mode: "itemised", scopeItemIds: [id(12)] }] });
  const sent = customerQuoteDocument(doc);
  expect(sent.lines.slice(0, 2).every(line => !("netPence" in line))).toBe(true);
  expect(sent.lines[2]!.netPence).toBe(5000);
  expect(sent.sections).toEqual([{ name: "Bathroom", mode: "room_total", scopeItemIds: [id(10), id(11)], totalPence: 40000 }, { name: "Hall", mode: "itemised", scopeItemIds: [id(12)] }]);
  expect(JSON.stringify(sent)).not.toMatch(/"netPence":(10000|30000)\b/u);
  expect(sent.totalPence).toBe(54000);
  const plain = quoteDocumentV1.parse(base(2));
  expect(customerQuoteDocument(plain)).toEqual(plain);
 });
});

describe("#1132 review: a one-total room never states a line price in its wording", () => {
 const withWords = (words: string[], mode: "room_total" | "itemised" = "room_total") => quoteDocumentV1.parse({ ...base(2), lines: base(2).lines.map((line, i) => ({ ...line, description: words[i]! })),
  sections: [{ name: "Bathroom", mode, scopeItemIds: [id(10), id(11)] }] });
 it("finds prices in figures, in words and in shorthand", () => {
  for (const said of ["move two sockets ninety pounds", "Move sockets £90", "move sockets 90 quid", "sockets for 2k", "sockets 90p each", "sockets GBP 90", "sockets one pound", "a grand for the sockets", "sockets fifty pence"])
   expect(statesPrice(said), said).toBe(true);
  for (const plain of ["Move two sockets", "Tile the floor 20 m²", "Fit 2 kitchen units", "Paint 3 walls", "Fit skirting 10 m", "Replace 4 pipes"])
   expect(statesPrice(plain), plain).toBe(false);
 });
 it("finds bare figures where a price sits, from the typed Smith example (second desktop review P1-5)", async () => {
  const fileModule = "node:fs";
  const { readFileSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string };
  const smith = JSON.parse(readFileSync(new URL("../../../docs/fixtures/ai/spoken-quote-understanding/capture-typed-rooms.v1.json", import.meta.url), "utf8")).cases.find((c: { id: string }) => c.id === "smith-typed").text as string;
  const clauses = smith.split(/(?<=[.,])\s+/u);
  for (const said of ["fit new ones for 2400", "tile the floor about 12 square metres at 60 a metre", "new suite supply and fit 3200", "Paint the hallway and landing, two coats, 650."])
   expect(clauses.join(" ")).toContain(said.replace(/\.$/u, ""));
  for (const said of ["fit new ones for 2400", "fit new ones for 2400,", "fit new ones for 2400 and tile the floor", "tile the floor about 12 square metres at 60 a metre", "new suite supply and fit 3200", "Paint the hallway and landing, two coats, 650.", "two coats, 65", "doors 50 each", "tile at £50/m²", "tile 20 m² at 50/m²", "fit doors at fifty a door", "fit doors for fifty", "ones for two thousand four hundred", "costs 90", "sockets for 1,200", "sockets 90.00", "fit 3 doors at 60 per door", "Fit tap 80 cash", "fit tap cash 80", "Fit tap, cash 80.", "Fit tap, cash: 80", "Fit tap (price: 80)", "Fit tap (price:80)", "Fit tap, cost = 80", "Fit tap price - 80", "Fit tap price – 80", "Fit tap price — 80", "Fit tap cost - eighty", "Fit tap @ 80", "Fit tap @80", "Fit tap cash eighty.", "cash 80.50", "fit tap eighty in cash", "tap 80 cash in hand"])
   expect(statesPrice(said), said).toBe(true);
  for (const plain of ["rip out the old units", "tile the floor about 12 square metres", "get the sparky to move two sockets", "Paint the hallway and landing, two coats", "Fit locks for 2 doors", "Scaffold for 2 weeks", "Tile 2400 mm wall", "Skirting 120 m", "Paint bedroom 2", "Fit 6 doors", "Fit one each side", "Fit 2 per room", "Done per room", "someone each day", "height a metre", "Paint bedrooms 1-3", "Start at 8:30", "Fit a shelf each side", "Customer pays cash", "Fit cash box"])
   expect(statesPrice(plain), plain).toBe(false);
 });
 it("lists only lines in one-total rooms, and the gate refuses that document", () => {
  const leaking = withWords(["Tile the floor", "move two sockets ninety pounds"]);
  expect(roomTotalPriceWording(leaking.lines, leaking.sections)).toEqual([{ room: "Bathroom", scopeItemId: id(11), description: "move two sockets ninety pounds" }]);
  expect(() => assertNoRoomTotalPriceWording(leaking)).toThrow("QUOTE_ROOM_PRICE_IN_WORDING");
  const itemised = withWords(["Tile the floor", "move two sockets ninety pounds"], "itemised");
  expect(roomTotalPriceWording(itemised.lines, itemised.sections)).toEqual([]);
  expect(() => assertNoRoomTotalPriceWording(itemised)).not.toThrow();
  expect(() => assertNoRoomTotalPriceWording(withWords(["Tile the floor", "Move two sockets"]))).not.toThrow();
  expect(() => assertNoRoomTotalPriceWording(quoteDocumentV1.parse(base(2)))).not.toThrow();
 });
});

describe("second desktop review P2-8: an exclusion at its allowed limits", () => {
 it("keeps the full 500-character words and 200-character reason, and the PDF wraps it", () => {
  const words = `Replace ${"the kitchen shelves ".repeat(30)}`.slice(0, 500).trim().padEnd(500, "x"), reason = "Customer keeps them ".repeat(10).slice(0, 200).trim().padEnd(200, "y");
  const exclusion = `${words}: ${reason}`;
  expect(exclusion.length).toBe(QUOTE_EXCLUSION_MAX);
  const document = quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, exclusions: [exclusion] });
  const rows = quotePdfText(document), from = rows.indexOf("EXCLUSIONS") + 1, to = rows.indexOf("QUALIFICATIONS");
  expect(rows.slice(from, to).join(" ")).toBe(exclusion.replace(/\s+/gu, " "));
  expect(rows.slice(from, to).every(row => row.length <= 84 || !row.includes(" "))).toBe(true);
  expect(renderQuotePdf(document).byteLength).toBeGreaterThan(0);
  expect(() => quoteDocumentV1.parse({ ...base(2), exclusions: [`${exclusion}z`] })).toThrow();
 });
});

describe("third desktop review: older snapshots render as approved, and a unit can state a price", () => {
 it("P1-5: a 122-character exclusion made before round 8 renders to the same bytes and hash", async () => {
  const cryptoModule = "node:crypto";
  const { createHash } = await import(cryptoModule) as { createHash(algorithm: "sha256"): { update(data: Uint8Array): { digest(encoding: "hex"): string } } };
  // Hash taken from the renderer at 30730c0 (before exclusions could wrap) for exactly this document.
  const exclusion = "Replace the kitchen shelves: the customer is keeping the existing shelves and will refit them after the tiling is finished";
  const pdf = renderQuotePdf(quoteDocumentV1.parse({ ...base(2), exclusions: [exclusion] }));
  expect(createHash("sha256").update(pdf).digest("hex")).toBe("743c02868ab2ea40727543ab94e6c6e641fd68bd8e0fb817aba3c188a5f51a16");
 });
 it("fourth desktop review P1-5: a new (marked) document wraps an ordinary 200-character exclusion to the page", () => {
  const exclusion = `${"Replace the kitchen shelves ".repeat(4).trim()}: ${"the customer is keeping them ".repeat(3).trim()}`.padEnd(200, ".");
  const rows = quotePdfText(quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, exclusions: [exclusion] }));
  const shown = rows.slice(rows.indexOf("EXCLUSIONS") + 1, rows.indexOf("QUALIFICATIONS"));
  expect(shown.length).toBeGreaterThan(1);
  expect(shown.every(row => row.length <= 84)).toBe(true);
  expect(shown.join(" ")).toBe(exclusion);
  // Unmarked, the same words print as they always did, on one line.
  const legacy = quotePdfText(quoteDocumentV1.parse({ ...base(2), exclusions: [exclusion] }));
  expect(legacy.slice(legacy.indexOf("EXCLUSIONS") + 1, legacy.indexOf("QUALIFICATIONS"))).toEqual([exclusion]);
 });
 it("P2-6: a one-total room refuses a unit that states a rate, and says which", () => {
  const doc = quoteDocumentV1.parse({ ...base(2), lines: base(2).lines.map((line, i) => ({ ...line, description: i ? "Labour" : "Tile the floor", unit: i ? "day (£180/day)" : "item" })),
   sections: [{ name: "Bathroom", mode: "room_total", scopeItemIds: [id(10), id(11)] }] });
  expect(roomTotalPriceWording(doc.lines, doc.sections)).toEqual([{ room: "Bathroom", scopeItemId: id(11), description: "Labour", unit: "day (£180/day)" }]);
  expect(() => assertNoRoomTotalPriceWording(doc)).toThrow("QUOTE_ROOM_PRICE_IN_WORDING");
  expect(() => assertNoRoomTotalPriceWording({ ...doc, sections: [{ name: "Bathroom", mode: "itemised", scopeItemIds: [id(10), id(11)] }] })).not.toThrow();
 });
});

describe("H1 QE-02: a word longer than the page wraps in a new quote PDF", () => {
 const long = `Supply${"x".repeat(294)}`;
 it("breaks an unbroken 300-character description, room name and exclusion into rows that fit the page", () => {
  const lines = base(2).lines.map((line, i) => i ? line : { ...line, description: long });
  const plain = quotePdfText(quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, lines, exclusions: [long] }));
  expect(QUOTE_PDF_LAYOUT).toBe(3);
  expect(plain.every(row => row.length <= 84)).toBe(true);
  expect(plain.join("")).toContain(long);
  const rooms = quotePdfText(quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, lines, sections: [{ name: `Kitchen${"k".repeat(93)}`, mode: "itemised", scopeItemIds: [id(10), id(11)] }] }));
  expect(rooms.every(row => row.length <= 84)).toBe(true);
  expect(rooms.join("")).toContain(`ROOM:Kitchen${"k".repeat(93)}`);
  expect(renderQuotePdf(quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, lines })).byteLength).toBeGreaterThan(0);
 });
 it("desktop Codex P2: wraps by drawn width, so a run of wide letters still fits the page", () => {
  const wide = "W".repeat(300), words = `Fit ${"WWWW MMMM ".repeat(20)}`.trim();
  expect(quotePdfRowWidth("W".repeat(84))).toBeGreaterThan(QUOTE_PDF_ROW_POINTS);
  const lines = base(2).lines.map((line, i) => ({ ...line, description: i ? words : wide }));
  const rows = quotePdfText(quoteDocumentV1.parse({ ...base(2), pdfLayout: QUOTE_PDF_LAYOUT, lines, exclusions: [wide, words] }));
  expect(rows.every(row => quotePdfRowWidth(row) <= QUOTE_PDF_ROW_POINTS && row.length <= 84)).toBe(true);
  expect(rows.join("")).toContain(wide);
  expect(rows.join(" ")).toContain(words);
 });
 it("prints an older snapshot (layout 2 or unmarked) exactly as before", () => {
  const lines = base(2).lines.map((line, i) => i ? line : { ...line, description: long });
  for (const mark of [{ pdfLayout: 2 as const }, {}]) {
   const rows = quotePdfText(quoteDocumentV1.parse({ ...base(2), ...mark, lines, exclusions: [long] }));
   expect(rows.slice(rows.indexOf("EXCLUSIONS") + 1, rows.indexOf("QUALIFICATIONS"))).toEqual([long]);
   expect(rows.some(row => row.includes(long))).toBe(true);
  }
 });
});
