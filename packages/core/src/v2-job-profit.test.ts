import { describe, expect, it } from "vitest";
import { v2JobProfit, v2ExpectedLabour, v2JobProfitV1 } from "./v2-job-profit.js";

describe("V2-K10 recorded job profit", () => {
  it("shows the corrected ex-VAT example without a forecast", () => {
    expect(v2JobProfit("1840000", "125000", "910000")).toEqual({
      version: "v2-job-profit.v1", currency: "GBP", taxBasis: "ex-VAT",
      quoted: { pence: 1840000, currency: "GBP" }, approvedExtras: { pence: 125000, currency: "GBP" }, jobTotal: { pence: 1965000, currency: "GBP" },
      recordedCosts: { pence: 910000, currency: "GBP" }, leftInBudget: { pence: 1055000, currency: "GBP" }, spentPercent: "46.31",
      notice: "Costs recorded so far only.",
      summary: "Quoted £18,400.00, approved extras £1,250.00, job total £19,650.00, recorded costs so far £9,100.00 (46.31% spent so far), £10,550.00 left in the budget. All figures ex-VAT.",
    });
  });
  it.each([null, "0"])("has no percentage without an accepted price: %s", quoted => {
    const result = v2JobProfit(quoted, "10000", "100");
    expect(result.summary).toContain("No accepted price yet");
    expect(result.summary).not.toContain("%");
    expect(result.spentPercent).toBeNull();
    expect(result.leftInBudget).toBeNull();
  });
  it("has no percentage when approved omissions reduce the total to zero", () => {
    const zero = v2JobProfit("100", "-100", "20");
    expect(zero.spentPercent).toBeNull();
    // Pre-review P2 on #1268: there is an accepted price, so never say there is none.
    expect(zero.summary).not.toContain("No accepted price yet");
    expect(zero.summary).toContain("job total £0.00");
    expect(v2JobProfit("100", "-150", "20").summary).toContain("job total -£0.50");
  });
  it("keeps overspend, omissions and supplier credits signed", () => {
    expect(v2JobProfit("10000", "-2000", "10000")).toMatchObject({ leftInBudget: { pence: -2000, currency: "GBP" }, spentPercent: "125.00" });
    expect(v2JobProfit("10000", "0", "-100")).toMatchObject({ recordedCosts: { pence: -100, currency: "GBP" }, leftInBudget: { pence: 10100, currency: "GBP" }, spentPercent: "-1.00" });
  });
  it("uses the existing half-even rule for display ties", () => {
    expect(v2JobProfit("20000", "0", "1").spentPercent).toBe("0.00");
    expect(v2JobProfit("20000", "0", "3").spentPercent).toBe("0.02");
  });
  it("returns money only as the shared { pence, currency } shape", () => {
    expect(v2JobProfitV1.safeParse({ ...v2JobProfit("100", "0", "0"), quoted: "1.00" }).success).toBe(false);
    expect(v2JobProfitV1.safeParse({ ...v2JobProfit("100", "0", "0"), quoted: { pence: 1.5, currency: "GBP" } }).success).toBe(false);
    expect(v2JobProfitV1.safeParse({ ...v2JobProfit("100", "0", "0"), quoted: { pence: 1_000_000_000_001, currency: "GBP" } }).success).toBe(false);
  });
  it("refuses out-of-range totals instead of truncating them", () => {
    expect(() => v2JobProfit("1000000000000", "1", "0")).toThrow();
    expect(() => v2JobProfit("1", "0", "1000000000001")).toThrow();
  });
});

describe("Q129 expected labour", () => {
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  it("counts each crew record once per date, prices it at its day-rate to the penny, and never prices a day with no rate", () => {
    const labour = v2ExpectedLabour([
      { assigneeRef: a, scheduledDate: "2027-01-04" }, { assigneeRef: a.toUpperCase(), scheduledDate: "2027-01-04" },
      { assigneeRef: a, scheduledDate: "2027-01-05" }, { assigneeRef: b, scheduledDate: "2027-01-04" },
      { assigneeRef: a, scheduledDate: null }, { assigneeRef: null, scheduledDate: "2027-01-06" }, {},
    ], new Map([[a, "18050"]]));
    expect(labour).toEqual({ costPence: 36100n, crewDays: 3, unratedCrewDays: 1 });
  });
  it("adds the estimate to the profit as its own figure, leaving recorded costs and the budget unchanged", () => {
    const plain = v2JobProfit("1840000", "125000", "910000");
    const withLabour = v2JobProfit("1840000", "125000", "910000", { costPence: 36100n, crewDays: 3, unratedCrewDays: 1 });
    expect(plain.expectedLabour).toBeUndefined();
    expect(withLabour).toMatchObject({ recordedCosts: plain.recordedCosts, leftInBudget: plain.leftInBudget, spentPercent: plain.spentPercent,
      expectedLabour: { cost: { pence: 36100, currency: "GBP" }, crewDays: 3, unratedCrewDays: 1 } });
    expect(withLabour.summary).toBe(`${plain.summary} Expected labour from the plan: £361.00 for 2 crew-days at your day rates; 1 crew-day with no day rate yet is not counted. This is an estimate, not a recorded cost.`);
    expect(v2JobProfit("100", "0", "0", { costPence: 0n, crewDays: 0, unratedCrewDays: 0 }).expectedLabour).toBeUndefined();
  });
});

describe("Q130B expected materials from the accepted quote", () => {
  it("adds the price book's cost of the costed lines as its own figure, after labour, leaving recorded costs and the budget unchanged", () => {
    const plain = v2JobProfit("1840000", "125000", "910000");
    const labour = { costPence: 36100n, crewDays: 3, unratedCrewDays: 1 };
    const both = v2JobProfit("1840000", "125000", "910000", labour, { costPence: 13188n, pricedLines: 2, uncostedLines: 1 });
    expect(both).toMatchObject({ recordedCosts: plain.recordedCosts, leftInBudget: plain.leftInBudget, spentPercent: plain.spentPercent,
      expectedMaterials: { cost: { pence: 13188, currency: "GBP" }, pricedLines: 2, uncostedLines: 1 } });
    expect(both.summary).toBe(`${v2JobProfit("1840000", "125000", "910000", labour).summary} Expected materials from the accepted quote: £131.88 for 2 priced lines at your price book's cost; 1 line with no known cost is not counted. This is an estimate, not a recorded cost.`);
  });
  it("says when no line could be costed, and leaves the figure out when the quote had no price-book lines", () => {
    const none = v2JobProfit("100", "0", "0", undefined, { costPence: 0n, pricedLines: 0, uncostedLines: 2 });
    expect(none.expectedMaterials).toEqual({ cost: { pence: 0, currency: "GBP" }, pricedLines: 0, uncostedLines: 2 });
    expect(none.summary).toContain("Expected materials from the accepted quote: £0.00 for 0 priced lines at your price book's cost; 2 lines with no known cost are not counted.");
    expect(v2JobProfit("100", "0", "0", undefined, { costPence: 0n, pricedLines: 0, uncostedLines: 0 }).expectedMaterials).toBeUndefined();
    expect(v2JobProfit("100", "0", "0").expectedMaterials).toBeUndefined();
  });
  it("refuses a cost outside the money range", () => {
    expect(() => v2JobProfit("100", "0", "0", undefined, { costPence: 1_000_000_000_001n, pricedLines: 1, uncostedLines: 0 })).toThrow();
  });
});
