import { describe, expect, it } from "vitest";
import { deriveBaseline } from "./enterprise-baseline.js";
import { computeEnterpriseRecoveryShare, enterpriseCommercialPolicyV2, enterpriseYearOneCharges } from "./enterprise-recovery-share.js";

const exact = (numerator: number | bigint, denominator: number | bigint = 1) => ({ numerator: String(numerator), denominator: String(denominator) });
const level = (numerator: number, denominator = 1) => ({ status: "complete", unit: "pence_per_job", knownExact: exact(numerator, denominator), unknownValues: 0 });
// Starting level £40 a job; 1,000 jobs = £40,000 of extras the firm would have billed anyway.
const input = (change: Record<string, unknown> = {}) => ({ version: "enterprise-recovery-share-input.v1", licencePence: 900_000,
  startingLevel: level(4_000), jobs: 1_000, paidExtrasNet: exact(9_000_000), paidRecoveredNet: exact(6_000_000),
  priorNetPostedPence: 0, compensatesDerivationId: null, ...change });
const link = "11111111-1111-4111-8111-111111111111";
const share = (change?: Record<string, unknown>) => computeEnterpriseRecoveryShare(input(change));

describe("Enterprise licence prices (D16 v2)", () => {
  it.each([
    ["about_50", 900_000, 1_200_000, 300_000, 1_500_000], ["about_150", 2_200_000, 2_800_000, 600_000, 4_000_000],
    ["about_400", 4_300_000, 5_500_000, 1_200_000, 9_000_000],
  ])("%s", (size, opening, standard, setup, fixed) => {
    const base = { version: "enterprise-year-one-input.v1", size, systemLinks: 0, paidTrial: false };
    const open = enterpriseYearOneCharges({ ...base, offer: "licence_and_share", band: "opening" });
    expect([open.licence.pence, open.setup.pence, open.total.pence, open.shareCap?.pence]).toEqual([opening, setup, opening + setup, opening * 2]);
    expect(enterpriseYearOneCharges({ ...base, offer: "licence_and_share", band: "standard" }).licence.pence).toBe(standard);
    const flat = enterpriseYearOneCharges({ ...base, offer: "fixed_price" });
    expect([flat.licence.pence, flat.shareCap]).toEqual([fixed, null]);
  });
  it("adds system links and takes a paid trial off year one", () => {
    expect(enterpriseYearOneCharges({ version: "enterprise-year-one-input.v1", offer: "licence_and_share", size: "about_50",
      band: "opening", systemLinks: 2, paidTrial: true }).total.pence).toBe(900_000 + 300_000 + 240_000 - 200_000);
  });
  it("refuses a fixed price with an opening band, and unknown sizes", () => {
    const base = { version: "enterprise-year-one-input.v1", offer: "fixed_price", size: "about_50", systemLinks: 0, paidTrial: false };
    expect(() => enterpriseYearOneCharges({ ...base, band: "opening" })).toThrow("INVALID_INPUT");
    expect(() => enterpriseYearOneCharges({ ...base, size: "about_60" })).toThrow("INVALID_INPUT");
  });
  it("stays proposed and authorises no charge", () => {
    expect(enterpriseCommercialPolicyV2.status).toBe("proposed");
    expect(share().chargeAuthorized).toBe(false);
  });
});

describe("Enterprise Recovery share", () => {
  it("takes 20% of paid extras above the starting level", () => {
    const result = share();
    expect(result.startingLevel).toEqual({ numerator: 4_000_000n, denominator: 1n });
    expect(result.aboveStartingLevel).toEqual({ numerator: 5_000_000n, denominator: 1n });
    expect(result.cumulativeShare.pence).toBe(1_000_000);
  });
  it("charges nothing at or below the starting level", () => {
    expect(share({ paidExtrasNet: exact(4_000_000), paidRecoveredNet: exact(4_000_000) }).cumulativeShare.pence).toBe(0);
    expect(share({ paidExtrasNet: exact(100), paidRecoveredNet: exact(100) }).cumulativeShare.pence).toBe(0);
  });
  it("never charges on more than came through Complete Works", () => {
    expect(share({ paidRecoveredNet: exact(1_000_000) }).cumulativeShare.pence).toBe(200_000);
    expect(share({ paidRecoveredNet: exact(0) }).cumulativeShare.pence).toBe(0);
  });
  it("stops at twice the licence", () => {
    const at = share({ paidExtrasNet: exact(13_000_000), paidRecoveredNet: exact(13_000_000) });
    expect([at.cumulativeShare.pence, at.capped]).toEqual([1_800_000, false]);
    const over = share({ paidExtrasNet: exact(50_000_000), paidRecoveredNet: exact(50_000_000), priorNetPostedPence: 1_700_000 });
    expect([over.uncappedShare.pence, over.cumulativeShare.pence, over.capped, over.postingDelta.pence]).toEqual([9_200_000, 1_800_000, true, 100_000]);
  });
  it("posts only the change since last month, and reverses a refund only with a link", () => {
    expect(share({ priorNetPostedPence: 400_000 }).postingDelta.pence).toBe(600_000);
    const refunded = { paidExtrasNet: exact(8_000_000), paidRecoveredNet: exact(5_000_000), priorNetPostedPence: 1_000_000 };
    expect(() => share(refunded)).toThrow("COMPENSATION_LINK_REQUIRED");
    expect(share({ ...refunded, compensatesDerivationId: link }).postingDelta.pence).toBe(-200_000);
  });
  it("rounds once, half to even, on the exact total", () => {
    // 20% of 2.5p is exactly 0.5p, and of 7.5p exactly 1.5p.
    const zero = { startingLevel: level(0) };
    expect(share({ ...zero, paidExtrasNet: exact(5, 2), paidRecoveredNet: exact(5, 2) }).cumulativeShare.pence).toBe(0);
    expect(share({ ...zero, paidExtrasNet: exact(15, 2), paidRecoveredNet: exact(15, 2) }).cumulativeShare.pence).toBe(2);
    // An unrounded level: 1000/3 p a job over 3 jobs is exactly £10.
    expect(share({ startingLevel: level(1_000, 3), jobs: 3, paidExtrasNet: exact(2_000), paidRecoveredNet: exact(2_000) }).cumulativeShare.pence).toBe(200);
  });
  it("gives the same year-end total however it is split into months", () => {
    let posted = 0;
    for (const [jobs, paid] of [[250, 2_000_000], [500, 4_100_001], [800, 7_000_003], [1_000, 9_000_000]] as const)
      posted += share({ jobs, paidExtrasNet: exact(paid), paidRecoveredNet: exact(Math.min(paid, 6_000_000)), priorNetPostedPence: posted, compensatesDerivationId: link }).postingDelta.pence;
    expect(posted).toBe(share().cumulativeShare.pence);
  });
  it("refuses when the starting level is incomplete or missing, rather than reading it as zero", () => {
    expect(() => share({ startingLevel: { status: "incomplete", unit: "pence_per_job", knownExact: exact(4_000), unknownValues: 2 } })).toThrow("STARTING_LEVEL_REQUIRED");
    expect(() => share({ startingLevel: { status: "not_computable", unit: "pence_per_job", knownExact: null, unknownValues: 0 } })).toThrow("STARTING_LEVEL_REQUIRED");
  });
  it("refuses impossible or out-of-range amounts", () => {
    expect(() => share({ paidRecoveredNet: exact(9_000_001) })).toThrow("INVALID_INPUT");
    expect(() => share({ paidExtrasNet: exact(-1), paidRecoveredNet: exact(-1) })).toThrow("INVALID_INPUT");
    expect(() => share({ licencePence: 0 })).toThrow("INVALID_INPUT");
    expect(() => share({ jobs: 1.5 })).toThrow("INVALID_INPUT");
    expect(() => share({ paidExtrasNet: exact(10n ** 30n) })).toThrow("MONEY_LIMIT");
  });
  it("takes the starting level straight from the built baseline report", () => {
    const report = deriveBaseline({ version: "baseline-history.v1", environment: "synthetic_demo", sourceNamespace: "practice",
      sourceBatchId: "b1", sourceRevision: "r1", startMonth: "2026-01", endMonthExclusive: "2027-01", teamIds: ["a", "b"], jobs: [
        { sourceJobId: "j1", teamId: "a", month: "2026-02", extras: [{ sourceExtraId: "x1", sourceWorkId: "w1", reportedNet: { pence: 8_000, currency: "GBP" } }] },
        { sourceJobId: "j2", teamId: "a", month: "2026-03", extras: [] }] },
      { version: "baseline-cohorts.v1", pilotTeamIds: ["a"], restTeamIds: ["b"] });
    expect(share({ startingLevel: report.pilot.valuePerJob })).toEqual(share());
    expect(() => share({ startingLevel: report.rest.valuePerJob })).toThrow("STARTING_LEVEL_REQUIRED");
  });
});
