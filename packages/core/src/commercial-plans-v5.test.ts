import { describe, expect, it } from "vitest";
import {
  commercialPlanCatalogueV5, commercialPlanForPeople, commercialPriceBandOn, CommercialPlanError, computeCommercialPlanPeriod, freeQuoteAllowance,
} from "./commercial-plans-v5.js";

const fileModule = "node:fs";
const { readFileSync } = await import(fileModule) as { readFileSync(path: URL, encoding: "utf8"): string };

type Cover = "monthly" | "annual_prepaid" | "free";
const opening = { firstAcceptedOn: "2027-01-17", standardPriceFrom: null as string | null };
function period(startDate: string, length: number, day: (index: number) => { plan: string; cover?: Cover }, terms = opening, billingStartedOn = startDate) {
  const at = (index: number) => new Date(Date.parse(`${startDate}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
  return {
    version: "commercial-plan-period.v5", environment: "synthetic_demo", policyVersion: "subscription_pricing_policy_v5", terms, billingStartedOn,
    startDate, endDateExclusive: at(length),
    days: Array.from({ length }, (_, index) => ({ date: at(index), cover: "monthly" as Cover, ...day(index) })),
  };
}

describe("Commercial plans v5 (D09 v5)", () => {
  it("lists the prices Ben chose on 29 December 2026", () => {
    const rows = (band: string) => commercialPlanCatalogueV5(band).map(row => [row.plan, row.people, row.monthly.pence, row.annual.pence]);
    expect(rows("opening")).toEqual([["Solo", 1, 3900, 39000], ["Team", 5, 9900, 99000], ["Firm", 15, 17900, 179000]]);
    expect(rows("standard")).toEqual([["Solo", 1, 4900, 49000], ["Team", 5, 14900, 149000], ["Firm", 15, 24900, 249000]]);
    expect(commercialPlanCatalogueV5("opening").every(row => row.status === "proposed")).toBe(true);
  });

  it("picks a plan by people, and sends bigger companies to a conversation", () => {
    expect([1, 2, 5, 6, 15, 16].map(people => commercialPlanForPeople(people))).toEqual(["Solo", "Team", "Team", "Firm", "Firm", null]);
    for (const people of [0, -1, 1.5, "2", Number.NaN]) expect(() => commercialPlanForPeople(people)).toThrow(CommercialPlanError);
  });

  it("refuses any job count, so jobs can never change the bill", () => {
    const input = period("2027-02-17", 28, () => ({ plan: "Team" }));
    expect(computeCommercialPlanPeriod(input).principal.pence).toBe(9900);
    for (const field of ["jobs", "countedPlaces", "liveJobs", "fee", "found", "quoteValue"]) {
      expect(() => computeCommercialPlanPeriod({ ...input, [field]: 9 })).toThrow(CommercialPlanError);
      expect(() => computeCommercialPlanPeriod({ ...input, days: input.days.map(day => ({ ...day, [field]: 9 })) })).toThrow(CommercialPlanError);
    }
  });

  it("charges a full month exactly, whatever its length", () => {
    for (const [start, length] of [["2027-02-17", 28], ["2028-02-17", 29], ["2027-04-17", 30], ["2027-03-17", 31]] as const) {
      expect(computeCommercialPlanPeriod(period(start, length, () => ({ plan: "Solo" }))).principal.pence).toBe(3900);
    }
  });

  it("refuses a month that does not end on the next billing date, even when its days agree with each other", () => {
    const month = (start: string, length: number, from = start) => () =>
      computeCommercialPlanPeriod(period(start, length, () => ({ plan: "Solo" }), { firstAcceptedOn: "2027-01-17", standardPriceFrom: null }, from));
    // 17 March to 14 April is 28 days of a 31-day month: never a full price.
    for (const length of [28, 29, 30]) expect(month("2027-03-17", length)).toThrow(CommercialPlanError);
    expect(month("2027-02-17", 29)).toThrow(CommercialPlanError);
    expect(month("2027-02-17", 31)).toThrow(CommercialPlanError);
    expect(month("2028-02-17", 28)).toThrow(CommercialPlanError);
    expect(month("2027-04-17", 31)).toThrow(CommercialPlanError);
    // A start that is not one of this company's billing dates, or is before billing began.
    expect(month("2027-03-18", 31, "2027-02-17")).toThrow(CommercialPlanError);
    expect(month("2027-02-17", 28, "2027-03-17")).toThrow(CommercialPlanError);
  });

  it("follows the billing day through short months, leap years and month ends, with no gap or overlap", () => {
    const run = (from: string, lengths: readonly number[]) => {
      const starts: string[] = [];
      let start = from;
      for (const length of lengths) {
        const result = computeCommercialPlanPeriod(period(start, length, () => ({ plan: "Solo" }), { firstAcceptedOn: "2027-01-17", standardPriceFrom: null }, from));
        expect(result.principal.pence).toBe(3900);
        starts.push(start);
        start = result.endDateExclusive;
      }
      return [...starts, start];
    };
    expect(run("2027-01-17", [31, 28, 31])).toEqual(["2027-01-17", "2027-02-17", "2027-03-17", "2027-04-17"]);
    expect(run("2027-01-31", [28, 31, 30, 31])).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
    expect(run("2027-01-29", [30, 29])).toEqual(["2027-01-29", "2027-02-28", "2027-03-29"]);
    expect(run("2028-01-30", [30, 30])).toEqual(["2028-01-30", "2028-02-29", "2028-03-30"]);
    expect(run("2028-02-29", [29, 31])).toEqual(["2028-02-29", "2028-03-29", "2028-04-29"]);
    expect(run("2027-12-31", [31, 29, 31])).toEqual(["2027-12-31", "2028-01-31", "2028-02-29", "2028-03-31"]);
  });

  it("refuses a move to a smaller plan part-way through a month", () => {
    const move = (from: string, to: string) => () => computeCommercialPlanPeriod(period("2027-02-17", 28, index => ({ plan: index < 14 ? from : to })));
    expect(move("Team", "Solo")).toThrow(CommercialPlanError);
    expect(move("Firm", "Team")).toThrow(CommercialPlanError);
    expect(move("Solo", "Firm")().maximum.pence).toBe(17900);
  });

  it("charges a move to a bigger plan by the day, and the lines add up to the total", () => {
    const result = computeCommercialPlanPeriod(period("2027-03-17", 31, index => ({ plan: index < 10 ? "Solo" : "Team" })));
    // (10 x 3900 + 21 x 9900) / 31 = 7964.516...
    expect(result.principal.pence).toBe(7965);
    expect(result.lines.map(line => [line.plan, line.days, line.amount.pence])).toEqual([["Solo", 10, 1258], ["Team", 21, 6707]]);
    expect(result.maximum.pence).toBe(9900);
    expect(result).toMatchObject({ hypothetical: true, realExternalActions: 0 });
  });

  it("charges part of a month by the day when the free first job ends inside it", () => {
    const part = (start: string, length: number, paid: number, plan: string) =>
      computeCommercialPlanPeriod(period(start, length, index => ({ plan, cover: index < length - paid ? "free" : "monthly" }))).principal.pence;
    expect(part("2027-02-17", 28, 14, "Solo")).toBe(1950);
    // 3900 / 28 = 139.28..., 3900 x 27 / 28 = 3760.71...
    expect(part("2027-02-17", 28, 1, "Solo")).toBe(139);
    expect(part("2027-02-17", 28, 27, "Solo")).toBe(3761);
    expect(() => part("2027-03-17", 32, 1, "Solo")).toThrow(CommercialPlanError);
  });

  it("charges nothing for the free first job or a year already paid", () => {
    for (const cover of ["free", "annual_prepaid"] as const) {
      expect(computeCommercialPlanPeriod(period("2027-02-17", 28, () => ({ plan: "Firm", cover })))).toMatchObject({ principal: { pence: 0 }, lines: [] });
    }
  });

  it("keeps the opening price for 12 months, then moves only once the standard price has opened", () => {
    const early = { firstAcceptedOn: "2027-01-31", standardPriceFrom: "2027-06-01" };
    expect(commercialPriceBandOn(early, "2027-05-31")).toBe("opening");
    expect(commercialPriceBandOn(early, "2028-01-30")).toBe("opening");
    expect(commercialPriceBandOn(early, "2028-01-31")).toBe("standard");
    expect(commercialPriceBandOn({ ...early, standardPriceFrom: null }, "2030-01-01")).toBe("opening");
    expect(commercialPriceBandOn({ ...early, standardPriceFrom: "2029-01-01" }, "2028-12-31")).toBe("opening");
    expect(commercialPriceBandOn({ firstAcceptedOn: "2027-06-01", standardPriceFrom: "2027-06-01" }, "2027-06-01")).toBe("standard");
    expect(commercialPriceBandOn({ firstAcceptedOn: "2028-02-29", standardPriceFrom: "2028-06-01" }, "2029-02-28")).toBe("standard");
    expect(() => commercialPriceBandOn(early, "2027-01-30")).toThrow(CommercialPlanError);
  });

  it("refuses a month with a missing, repeated or shifted day", () => {
    const good = period("2027-02-17", 28, () => ({ plan: "Solo" }));
    const days = good.days;
    for (const bad of [
      { ...good, days: [days[1]!, ...days.slice(1)] }, { ...good, days: [...days].reverse() },
      { ...good, endDateExclusive: "2027-03-18" }, { ...good, startDate: "2027-02-18" }, { ...good, policyVersion: "subscription_pricing_policy_v4" },
      { ...good, environment: "production_billing" },
    ]) expect(() => computeCommercialPlanPeriod(bad)).toThrow(CommercialPlanError);
  });

  it("gives three free quotes a month without a paid plan, and never counts a changed version", () => {
    const ask = (paidPlan: boolean, quotesSentThisMonth: number, changedVersion = false) =>
      freeQuoteAllowance({ version: "free-quote-allowance.v5", paidPlan, changedVersion, quotesSentThisMonth });
    expect([0, 2, 3, 9].map(sent => ask(false, sent))).toEqual([
      { allowed: true, limited: true, left: 3 }, { allowed: true, limited: true, left: 1 },
      { allowed: false, limited: true, left: 0 }, { allowed: false, limited: true, left: 0 }]);
    expect(ask(false, 3, true)).toEqual({ allowed: true, limited: true, left: 0 });
    expect(ask(true, 40)).toEqual({ allowed: true, limited: false, left: null });
    expect(() => ask(false, -1)).toThrow(CommercialPlanError);
    // An unfinished first job is no longer a way round the limit.
    expect(() => freeQuoteAllowance({ version: "free-quote-allowance.v5", paidPlan: false, changedVersion: false, quotesSentThisMonth: 3, firstJob: "not_finished" })).toThrow(CommercialPlanError);
  });

  it("imports no job meter, fee, finding or provider code", () => {
    const source = readFileSync(new URL("commercial-plans-v5.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/gu)].map(match => match[1]);
    expect(imports.sort()).toEqual(["./job-work-timing.js", "./money.js", "./rational.js", "zod"]);
  });
});
