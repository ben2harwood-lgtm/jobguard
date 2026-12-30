import { z } from "zod";
import { MAX_MONEY_PENCE, money, moneyFromBigInt, type Money } from "./money.js";
import { divideRounded } from "./rational.js";

/**
 * D16 v2 (proposed): the contractor pays 10% of paid site-originated extras, or its agreed yearly minimum, whichever is
 * bigger, never both. The 10% lines come from the existing Enterprise fee statement and are untouched here; this only
 * works out the separate top-up line. Pure sums: nothing here records an agreement, posts or charges. Net of VAT.
 */
export const enterpriseMinimumPolicyV2 = Object.freeze({
  version: "enterprise_site_capture_policy_v2" as const, status: "proposed" as const,
  /** The lowest minimum on offer. Each customer's own amount is agreed and recorded, never worked out from its size. */
  lowestYearlyMinimumPence: 900_000,
  statementsPerYear: 12,
  /** Used only to suggest a start month; the agreement states the real one. */
  defaultStartMonthsAfterGoLive: 3,
});
export class EnterpriseMinimumError extends Error {
  constructor(readonly code: "INVALID_INPUT" | "MONEY_LIMIT") { super(code); this.name = "EnterpriseMinimumError"; }
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new EnterpriseMinimumError("INVALID_INPUT");
  return result.data;
}
const month = z.string().regex(/^2\d{3}-(?:0[1-9]|1[0-2])$/u).refine(v => !v.startsWith("2999-"));
function addMonths(value: string, months: number): string {
  const total = Number(value.slice(0, 4)) * 12 + Number(value.slice(5)) - 1 + months;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}
/** A suggestion for the agreement: three months after the go-live month. */
export function suggestedEnterpriseMinimumStart(goLiveMonth: unknown): string {
  return parse(month, addMonths(parse(month, goLiveMonth), enterpriseMinimumPolicyV2.defaultStartMonthsAfterGoLive));
}

export const enterpriseMinimumYearInputV1 = z.object({
  version: z.literal("enterprise-minimum-year-input.v1"),
  /** A free pilot has no minimum, so it cannot reach this sum. */
  agreement: z.literal("paid"),
  /** The amount agreed with this customer for a year, from its agreement version. */
  yearlyMinimumPence: z.number().int().min(enterpriseMinimumPolicyV2.lowestYearlyMinimumPence).max(MAX_MONEY_PENCE),
  /** First month of this minimum year, as written in the agreement. */
  startMonth: month,
  /**
   * The 10% fee total on each statement issued so far this year, in order. Refunds can make one negative. Leaving a year
   * early, or moving to a new agreement version, simply means fewer than 12.
   */
  feePenceByStatement: z.array(z.number().int().min(-MAX_MONEY_PENCE).max(MAX_MONEY_PENCE))
    .min(1).max(enterpriseMinimumPolicyV2.statementsPerYear),
}).strict();

export type EnterpriseMinimumStatement = Readonly<{
  statement: number; period: string;
  /** This month's 10% lines, exactly as supplied. */
  fee: Money;
  feeSoFar: Money; minimumSoFar: Money; topUpSoFar: Money;
  /** The separate top-up line: positive bills, negative credits back what was billed earlier. */
  topUpChange: Money;
  billed: Money; billedSoFar: Money;
}>;
export type EnterpriseMinimumYear = Readonly<{
  version: "enterprise-minimum-year.v1"; policyVersion: string; yearlyMinimum: Money; statements: readonly EnterpriseMinimumStatement[]; chargeAuthorized: false;
}>;
/**
 * Every statement of one minimum year. The top-up so far is the minimum so far less the fee so far, never below zero. A
 * fee total below zero counts as zero there. So billed so far = fee so far + max(0, minimum so far - max(0, fee so far)):
 * the bigger of the two once the fee is zero or more, and the minimum less the refund while it is below zero. The whole
 * year is worked out from its start each time, so rounding never builds up and nothing carries into the next year.
 */
export function computeEnterpriseMinimumYear(raw: unknown): EnterpriseMinimumYear {
  const input = parse(enterpriseMinimumYearInputV1, raw), policy = enterpriseMinimumPolicyV2;
  try {
    let feeSoFar = 0n, topUpBefore = 0n, billedSoFar = 0n;
    const statements = input.feePenceByStatement.map((pence, index): EnterpriseMinimumStatement => {
      const fee = BigInt(pence), statement = index + 1;
      feeSoFar += fee;
      const minimumSoFar = divideRounded(BigInt(input.yearlyMinimumPence) * BigInt(statement), BigInt(policy.statementsPerYear), "half_even");
      const counted = feeSoFar > 0n ? feeSoFar : 0n;
      const topUpSoFar = minimumSoFar > counted ? minimumSoFar - counted : 0n;
      const topUpChange = topUpSoFar - topUpBefore;
      topUpBefore = topUpSoFar;
      billedSoFar += fee + topUpChange;
      return Object.freeze({ statement, period: addMonths(input.startMonth, index), fee: moneyFromBigInt(fee), feeSoFar: moneyFromBigInt(feeSoFar),
        minimumSoFar: moneyFromBigInt(minimumSoFar), topUpSoFar: moneyFromBigInt(topUpSoFar), topUpChange: moneyFromBigInt(topUpChange),
        billed: moneyFromBigInt(fee + topUpChange), billedSoFar: moneyFromBigInt(billedSoFar) });
    });
    return Object.freeze({ version: "enterprise-minimum-year.v1" as const, policyVersion: policy.version, yearlyMinimum: money(input.yearlyMinimumPence),
      statements: Object.freeze(statements), chargeAuthorized: false as const });
  } catch { throw new EnterpriseMinimumError("MONEY_LIMIT"); }
}
