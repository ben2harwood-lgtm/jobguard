import { describe, expect, it } from "vitest";
import { downloadMessage, exportRefusal, exportUrl, leftOutLine, leftOutOf, thisMonth } from "./accounts-screen";

describe("V2-DF-11 accounts export screen", () => {
  it("asks for exactly the chosen kind, format and dates", () => {
    expect(exportUrl({ kind: "bills", format: "quickbooks", from: "2026-11-01", to: "2026-11-30" }))
      .toBe("/api/v2-backend/accounts/export?kind=bills&format=quickbooks&from=2026-11-01&to=2026-11-30");
  });
  it("starts on this month in London", () => {
    expect(thisMonth(new Date("2026-11-30T23:30:00Z"))).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(thisMonth(new Date("2026-06-30T23:30:00Z"))).toEqual({ from: "2026-07-01", to: "2026-07-01" });
  });
  it("explains each refusal plainly", () => {
    expect(exportRefusal("ACCOUNTS_EXPORT_TOO_MANY_ROWS")).toMatch(/shorter date range/u);
    expect(exportRefusal(undefined)).toMatch(/Check your connection/u);
  });
  it("reads the credits left out of a QuickBooks file, and treats an unreadable list as unknown, never as none", () => {
    const list = [{ kind: "credit_note", number: "CN-2", date: "2026-11-20", netPence: "-25005" }];
    expect(leftOutOf(encodeURIComponent(JSON.stringify(list)))).toEqual(list);
    expect(leftOutOf(null)).toBeNull();
    expect(leftOutOf("%E0%A4%A")).toBeNull();
    expect(leftOutOf(encodeURIComponent("{}"))).toBeNull();
    expect(leftOutLine(list[0] as never)).toBe("Credit note CN-2, 2026-11-20, -£250.05 net");
  });
  it("distinguishes a credit-only QuickBooks range from an empty range or an unreadable credit list", () => {
    const file = { name: "invoices.csv", rows: 0 };
    const leftOut = [{ kind: "credit_note" as const, number: "CN-2", date: "2026-11-20", netPence: "-25005" }];
    expect(downloadMessage({ ...file, leftOut })).toBe(
      "Downloaded invoices.csv with only the column names. These dates contain only credits. See the list below.");
    expect(downloadMessage({ ...file, leftOut: [] })).toContain("nothing in those dates");
    expect(downloadMessage({ ...file, leftOut: null })).toBe("Downloaded invoices.csv with only the column names.");
    expect(downloadMessage({ ...file, rows: 1, leftOut })).toBe("Downloaded invoices.csv with 1 row.");
  });
  it.each(["credit_note", "supplier_credit"] as const)("explains a credit-only range with %s entries", kind => {
    const file = { name: "credits.csv", rows: 0,
      leftOut: [{ kind, number: "C6", date: "2026-11-20", netPence: "-25005" }] };
    expect(downloadMessage(file)).toContain("These dates contain only credits. See the list below.");
    expect(downloadMessage(file)).not.toContain("nothing in those dates");
    expect(downloadMessage({ ...file, rows: 2, leftOut: [] })).toBe("Downloaded credits.csv with 2 rows.");
  });
  it("H1 EX-01: shows a credit note's VAT and total, a supplier credit net only, and explains too many credits", () => {
    expect(leftOutLine({ kind: "credit_note", number: "CN-3", date: "2026-11-21", netPence: "-25000", taxPence: "-5000", totalPence: "-30000" }))
      .toBe("Credit note CN-3, 2026-11-21, -£250.00 net, -£50.00 VAT, -£300.00 total");
    expect(leftOutLine({ kind: "supplier_credit", number: null, date: "2026-11-22", netPence: "-500", taxPence: null, totalPence: null }))
      .toBe("Supplier credit (no number), 2026-11-22, -£5.00 net");
    expect(exportRefusal("ACCOUNTS_EXPORT_TOO_MANY_CREDITS")).toMatch(/more than 20 .*Xero/u);
  });
});
