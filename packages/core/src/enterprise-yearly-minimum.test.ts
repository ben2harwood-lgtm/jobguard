import { describe, expect, it } from "vitest";
import { computeEnterpriseMinimumYear, enterpriseMinimumPolicyV2, suggestedEnterpriseMinimumStart } from "./enterprise-yearly-minimum.js";
import { MAX_MONEY_PENCE } from "./money.js";

const year = (yearlyMinimumPence: number, feePenceByStatement: readonly number[], change: Record<string, unknown> = {}) => computeEnterpriseMinimumYear({
  version: "enterprise-minimum-year-input.v1", agreement: "paid", yearlyMinimumPence, startMonth: "2027-04", feePenceByStatement, ...change });
const at = (result: ReturnType<typeof year>, statement: number) => result.statements[statement - 1]!;

describe("Enterprise yearly minimum (D16 v2, Appendix A)", () => {
  it("matches both worked examples Ben accepted: a £30,000 minimum", () => {
    // Statement 1 has no fee and bills £2,500 of top-up. Statement 2 brings £1,000 of fee.
    const second = at(year(3_000_000, [0, 100_000]), 2);
    expect([second.feeSoFar.pence, second.topUpSoFar.pence, second.fee.pence, second.topUpChange.pence, second.billed.pence])
      .toEqual([100_000, 400_000, 100_000, 150_000, 250_000]);
    // £3,500 of top-up has been billed by statement 5; at statement 6 the fee so far is £18,000 against £15,000.
    const sixth = year(3_000_000, [0, 100_000, 200_000, 300_000, 300_000, 900_000]);
    expect([at(sixth, 5).topUpSoFar.pence, at(sixth, 6).feeSoFar.pence, at(sixth, 6).minimumSoFar.pence]).toEqual([350_000, 1_800_000, 1_500_000]);
    expect([at(sixth, 6).topUpSoFar.pence, at(sixth, 6).topUpChange.pence]).toEqual([0, -350_000]);
    expect([at(sixth, 6).billed.pence, at(sixth, 6).billedSoFar.pence]).toEqual([550_000, 1_800_000]);
  });
  it("bills whichever is bigger at every statement, never both", () => {
    for (const fees of [[0, 0, 0], [500_000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [1, 74_999, 900_000, 0, 3], [75_000, 75_000, 75_001]]) {
      for (const row of year(900_000, fees).statements)
        expect(row.billedSoFar.pence).toBe(Math.max(row.minimumSoFar.pence, row.feeSoFar.pence));
    }
  });
  it("charges exactly the minimum for a quiet year and exactly the 10% for a busy one", () => {
    expect(at(year(900_000, Array(12).fill(0)), 12).billedSoFar.pence).toBe(900_000);
    const busy = year(900_000, Array(12).fill(100_000));
    expect(at(busy, 12).billedSoFar.pence).toBe(1_200_000);
    expect(busy.statements.every(row => row.topUpChange.pence === 0)).toBe(true);
  });
  it("rounds the running minimum once, so 12 statements add up exactly", () => {
    // £9,000.05 a year is 75,000.4166...p a month.
    const rows = year(900_005, Array(12).fill(0)).statements;
    expect(rows.map(row => row.billed.pence)).toEqual([75_000, 75_001, 75_000, 75_001, 75_000, 75_000, 75_001, 75_000, 75_001, 75_000, 75_001, 75_000]);
    expect(rows[11]!.billedSoFar.pence).toBe(900_005);
    // Exact half pennies go to even: 900,006 / 12 = 75,000.5 and 900,018 / 12 = 75,001.5.
    expect(at(year(900_006, [0]), 1).minimumSoFar.pence).toBe(75_000);
    expect(at(year(900_018, [0]), 1).minimumSoFar.pence).toBe(75_002);
  });
  it("pays a refund in full while the fee so far is below zero, and later fees use it up", () => {
    // £500 of fee last year is refunded this year: the customer pays the minimum less that £500.
    const row = at(year(900_000, [-50_000]), 1);
    expect([row.topUpSoFar.pence, row.billed.pence]).toEqual([75_000, 25_000]);
    // A refund of this year's fee brings the top-up back, so the total returns to the minimum.
    const back = year(900_000, [200_000, -200_000]);
    expect([at(back, 1).billed.pence, at(back, 2).topUpChange.pence, at(back, 2).billedSoFar.pence]).toEqual([200_000, 150_000, 150_000]);
  });
  it("bills the exact totals as the fee crosses zero, with a refund bigger than the minimum", () => {
    // £750 of minimum a month. Expected totals worked out by hand from the D16 wording.
    const rows = (fees: readonly number[]) => year(900_000, fees).statements.map(row => [row.billed.pence, row.billedSoFar.pence]);
    expect(rows([-50_000, 60_000])).toEqual([[25_000, 25_000], [125_000, 150_000]]);
    expect(rows([-200_000, 0, 150_000, 50_000, 500_000])).toEqual(
      [[-125_000, -125_000], [75_000, -50_000], [225_000, 175_000], [125_000, 300_000], [200_000, 500_000]]);
    // Two refunds in a row, then a month with nothing.
    expect(rows([100_000, -60_000, -60_000, 0])).toEqual([[100_000, 100_000], [50_000, 150_000], [55_000, 205_000], [75_000, 280_000]]);
  });
  it("stops at the last statement issued, and a later statement never changes an earlier one", () => {
    const five = year(900_000, [0, 10_000, 0, 0, 0]), full = year(900_000, [0, 10_000, 0, 0, 0, 800_000, 0]);
    expect(at(five, 5).billedSoFar.pence).toBe(375_000);
    expect(full.statements.slice(0, 5)).toEqual(five.statements);
  });
  it("names each month across the year end, and suggests a start three months after go-live", () => {
    const rows = year(900_000, Array(12).fill(0), { startMonth: "2027-11" }).statements;
    expect([rows[0]!.period, rows[1]!.period, rows[2]!.period, rows[11]!.period]).toEqual(["2027-11", "2027-12", "2028-01", "2028-10"]);
    expect(["2027-01", "2027-10", "2027-12"].map(suggestedEnterpriseMinimumStart)).toEqual(["2027-04", "2028-01", "2028-03"]);
    expect(() => suggestedEnterpriseMinimumStart("2998-10")).toThrow("INVALID_INPUT");
  });
  it("refuses a pilot, a minimum below £9,000, a 13th statement and anything it does not know", () => {
    for (const change of [{ agreement: "pilot" }, { yearlyMinimumPence: 899_999 }, { yearlyMinimumPence: 900_000.5 }, { feePenceByStatement: [] },
      { feePenceByStatement: Array(13).fill(0) }, { feePenceByStatement: [0.5] }, { startMonth: "2027-13" }, { people: 50 }, { setupPence: 300_000 }, { licencePence: 1 }])
      expect(() => year(900_000, [0], change)).toThrow("INVALID_INPUT");
    expect(() => year(900_000, [MAX_MONEY_PENCE, MAX_MONEY_PENCE])).toThrow("MONEY_LIMIT");
  });
  it("stays proposed and authorises no charge", () => {
    expect(enterpriseMinimumPolicyV2.status).toBe("proposed");
    expect(year(900_000, [0]).chargeAuthorized).toBe(false);
  });
});
