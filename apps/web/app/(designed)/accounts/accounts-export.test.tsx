import { describe, expect, it } from "vitest";
import { exportRefusal, exportUrl, leftOutLine, leftOutOf, thisMonth } from "./accounts-screen";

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
    expect(leftOutOf(null)).toEqual([]);
    expect(leftOutOf("%E0%A4%A")).toBeNull();
    expect(leftOutOf(encodeURIComponent("{}"))).toBeNull();
    expect(leftOutLine(list[0] as never)).toBe("Credit note CN-2, 2026-11-20, -£250.05 net");
  });
});
