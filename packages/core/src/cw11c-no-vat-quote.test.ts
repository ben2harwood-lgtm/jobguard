import { describe, expect, it } from "vitest";
import { assembleDraftFinalAccount } from "./final-account.js";
import { money } from "./money.js";
import { quotePdfText, renderQuotePdf, snapshotQuote } from "./quote-document.js";
import { evaluateDraftQuote, quoteNoVat, type QuoteLine } from "./quote.js";
import { candidateM1TaxPolicy, NOT_VAT_REGISTERED, UnsupportedTaxTreatmentError } from "./tax.js";

// CW-11c: a builder who isn't VAT-registered prices quotes with no VAT. Main and registered builders are unchanged.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const line = (n: number, patch: Partial<QuoteLine> = {}): QuoteLine => ({ id: id(n), scopeItemId: id(100 + n), scopeRevisionId: id(200 + n),
  description: `Line ${n}`, origin: "captured", included: true, exclusionReason: null, quantity: "2.5", unit: "hour", unitRatePence: 12333,
  discountPercent: "5", taxTreatment: "standard_rate_20", rateProvenance: "entered", category: null, region: null, ...patch });
const policy = { currency: "GBP", taxPolicyVersion: "candidate_m1_standard_v1" };
const noVat = (lines: QuoteLine[]) => lines.map(item => ({ ...item, taxTreatment: NOT_VAT_REGISTERED }));
const totals = (result: ReturnType<typeof evaluateDraftQuote>) =>
  [result.totals.subtotal.pence, result.totals.discount.pence, result.totals.net.pence, result.totals.tax.pence, result.totals.total.pence];

describe("CW-11c no-VAT quote totals", () => {
  const lines = [line(1), line(2, { quantity: "1", unitRatePence: 72555, discountPercent: "0" })];

  it("a non-registered firm's quote adds no VAT: the same net, tax 0, total = net, and it can be issued", () => {
    const standard = evaluateDraftQuote({ ...policy, lines });
    const free = evaluateDraftQuote({ ...policy, lines: noVat(lines), allowNotVatRegistered: true });
    expect(free.issuable).toBe(true);
    expect(free.totals.net.pence).toBe(standard.totals.net.pence);
    expect(totals(free)).toEqual([...totals(standard).slice(0, 3), 0, standard.totals.net.pence]);
    expect(free.totals.taxGroups).toEqual([{ treatment: NOT_VAT_REGISTERED, net: free.totals.net, tax: money(0) }]);
    expect(quoteNoVat(noVat(lines))).toBe(true);
  });

  it("a registered firm's totals are unchanged by the new option (pinned)", () => {
    const before = evaluateDraftQuote({ ...policy, lines });
    const allowed = evaluateDraftQuote({ ...policy, lines, allowNotVatRegistered: true });
    expect(totals(allowed)).toEqual(totals(before));
    // Pinned from v2/main's code before CW-11c: £1,033.87 subtotal, £15.41 discount, £1,018.46 net, £203.69 VAT, £1,222.15.
    expect(totals(before)).toEqual([103387, 1541, 101846, 20369, 122215]);
    expect(before.totals.taxGroups[0]!.treatment).toBe("standard_rate_20");
  });

  it("one quote never mixes the two: a mixed quote can't be issued", () => {
    const mixed = evaluateDraftQuote({ ...policy, lines: [line(1, { taxTreatment: NOT_VAT_REGISTERED }), line(2)], allowNotVatRegistered: true });
    expect(mixed.issuable).toBe(false);
    expect(mixed.blockers.map(blocker => blocker.message)).toContain("Line 1: one quote can't mix lines with and without VAT.");
  });

  it("main is unchanged: without the V2 check a no-VAT line is unsupported, and the tax policy still refuses it", () => {
    const main = evaluateDraftQuote({ ...policy, lines: noVat(lines) });
    expect(main.issuable).toBe(false);
    expect(main.blockers.every(blocker => blocker.code === "unsupported_tax")).toBe(true);
    expect(main.totals.tax.pence).toBe(candidateM1TaxPolicy.calculateGroup(main.totals.net, "standard_rate_20").pence);
    expect(() => candidateM1TaxPolicy.calculateGroup(money(100), NOT_VAT_REGISTERED)).toThrow(UnsupportedTaxTreatmentError);
  });
});

describe("CW-11c no-VAT quote document", () => {
  const document = (patch: Record<string, unknown> = {}) => ({ schemaVersion: "quote-document.v1", documentVersion: 2, reference: "Q-0002",
    quoteRevisionId: id(1), currency: "GBP", issuer: { name: "A Builder Ltd", address: ["1 Trade Road", "London"], email: "builder@example.test" },
    customer: { name: "Synthetic Customer", address: ["2 Fixture Lane"], email: "customer@example.invalid" },
    lines: [{ scopeItemId: id(2), description: "Fit cabinets", quantity: "1", unit: "item", netPence: 81055 }], exclusions: [],
    qualifications: ["Synthetic fixture only"], subtotalPence: 81055, discountPencePence: undefined, discountPence: 0, netPence: 81055,
    taxPence: 16211, totalPence: 97266, ...patch });
  const plain = () => { const { discountPencePence: _drop, ...rest } = document(); return rest; };

  it("prints \"No VAT (not VAT-registered)\" instead of a VAT row, and its total is the net", () => {
    const { discountPencePence: _drop, ...free } = document({ noVat: true, taxPence: 0, totalPence: 81055 });
    const rows = quotePdfText(snapshotQuote(free));
    expect(rows).toContain("No VAT (not VAT-registered)");
    expect(rows.some(row => /^VAT /u.test(row))).toBe(false);
    expect(rows).toContain("TOTAL GBP 810.55");
  });

  it("a document that says no VAT can't carry VAT", () => {
    const { discountPencePence: _drop, ...wrong } = document({ noVat: true });
    expect(() => snapshotQuote(wrong)).toThrow(/NO_VAT_QUOTE_HAS_TAX/u);
  });

  it("a document that says no VAT must total its net (Codex BA17)", () => {
    const { discountPencePence: _drop, ...wrong } = document({ noVat: true, taxPence: 0, totalPence: 97266 });
    expect(() => snapshotQuote(wrong)).toThrow(/NO_VAT_QUOTE_TOTAL_NOT_NET/u);
    const { discountPencePence: _also, ...right } = document({ noVat: true, taxPence: 0, totalPence: 81055 });
    expect(() => snapshotQuote(right)).not.toThrow();
  });

  it("a registered firm's document is byte for byte as before (pinned)", () => {
    const rows = quotePdfText(snapshotQuote(plain()));
    expect(rows).toContain("VAT GBP 162.11");
    expect(rows).toContain("TOTAL GBP 972.66");
    expect(rows.some(row => row.includes("No VAT"))).toBe(false);
    const bytes = renderQuotePdf(snapshotQuote(plain()));
    expect([bytes.length, fnv1a(bytes)]).toEqual(PINNED_REGISTERED_PDF);
  });
});

describe("CW-11c final account follows the accepted quote", () => {
  const baseline = { kind: "baseline" as const, sourceId: "b", scopeItemId: "scope-b", commercialRevisionId: "quote-r1", description: "Frozen baseline",
    netPence: 72555, approvalId: null };
  const extra = { kind: "variation" as const, sourceId: "v", scopeItemId: "scope-v", commercialRevisionId: "variation-r1", description: "Approved extra",
    netPence: 8500, approvalId: "approval-v" };
  const input = { baselineLines: [baseline], approvedVariationLines: [extra], proof: [], mandatoryProofRequirements: [] };

  it("the audit job's figures are unchanged for a registered firm: £810.55 net, £162.11 VAT, £972.66", () => {
    const account = assembleDraftFinalAccount(input);
    expect([account.totals.net.pence, account.totals.tax.pence, account.totals.total.pence]).toEqual([81055, 16211, 97266]);
  });

  it("a no-VAT quote's final account charges no VAT; its source is unchanged, as the lock recomputes it from the lines", () => {
    const registered = assembleDraftFinalAccount(input), free = assembleDraftFinalAccount({ ...input, noVat: true });
    expect([free.totals.net.pence, free.totals.tax.pence, free.totals.total.pence]).toEqual([81055, 0, 81055]);
    // The database's lock trigger rebuilds this source from the stored lines and proof (0765), so it must not carry the mode.
    expect(free.canonicalSource).toBe(registered.canonicalSource);
  });
});

// Pinned from v2/main's code before CW-11c (its sha256 was 2c3bb154…3b5ef4); core has no node types, so FNV-1a here.
const PINNED_REGISTERED_PDF: [number, string] = [1224, "8d77f71a"];
function fnv1a(bytes: Iterable<number>): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) { hash ^= byte; hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, "0");
}
