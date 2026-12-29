import { z } from "zod";
import { compareExactPence, exactPence, addExactPence, multiplyExactPence, exactPenceV1, parseExactPence, calculateCumulativeFee, serializeExactPence, type ExactPence } from "./cumulative-fee.js";
import { MAX_MONEY_PENCE, money, moneyFromBigInt, type Money } from "./money.js";

/**
 * D16 v2 (proposed): yearly licence by company size plus a 20% Recovery share of paid extras above the firm's own
 * starting level, capped at twice the licence. Pure sums only: nothing here records an agreement, posts or charges.
 * All amounts are net of VAT.
 */
export const enterpriseCommercialPolicyV2 = Object.freeze({
  version: "enterprise_recovery_share_policy_v2" as const, status: "proposed" as const,
  shareRate: Object.freeze({ numerator: 20n, denominator: 100n }),
  shareCapLicenceMultiple: 2, termMonths: 12, openingPriceCustomers: 3,
  systemLinkPencePerYear: 120_000, trialPence: 200_000, trialDays: 60,
  sizes: Object.freeze({
    about_50: Object.freeze({ openingLicencePence: 900_000, standardLicencePence: 1_200_000, setupPence: 300_000, fixedPricePence: 1_500_000 }),
    about_150: Object.freeze({ openingLicencePence: 2_200_000, standardLicencePence: 2_800_000, setupPence: 600_000, fixedPricePence: 4_000_000 }),
    about_400: Object.freeze({ openingLicencePence: 4_300_000, standardLicencePence: 5_500_000, setupPence: 1_200_000, fixedPricePence: 9_000_000 }),
  }),
});
const size = z.enum(["about_50", "about_150", "about_400"]);
const pence = z.number().int().nonnegative().max(MAX_MONEY_PENCE);

export class EnterpriseRecoveryShareError extends Error {
  constructor(readonly code: "INVALID_INPUT" | "STARTING_LEVEL_REQUIRED" | "COMPENSATION_LINK_REQUIRED" | "MONEY_LIMIT") {
    super(code); this.name = "EnterpriseRecoveryShareError";
  }
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new EnterpriseRecoveryShareError("INVALID_INPUT");
  return result.data;
}
function bounded<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    if (error instanceof EnterpriseRecoveryShareError) throw error;
    throw new EnterpriseRecoveryShareError("MONEY_LIMIT");
  }
}

/** The two offers are separate shapes, so a fixed price can never carry an opening band or a share. */
export const enterpriseYearOneInputV1 = z.discriminatedUnion("offer", [
  z.object({ version: z.literal("enterprise-year-one-input.v1"), offer: z.literal("licence_and_share"), size,
    band: z.enum(["opening", "standard"]), systemLinks: z.number().int().min(0).max(100), paidTrial: z.boolean() }).strict(),
  z.object({ version: z.literal("enterprise-year-one-input.v1"), offer: z.literal("fixed_price"), size,
    systemLinks: z.number().int().min(0).max(100), paidTrial: z.boolean() }).strict(),
]);
/** Year-one charges known at signing. The share is separate: it depends on what is recovered and paid. */
export function enterpriseYearOneCharges(raw: unknown) {
  const input = parse(enterpriseYearOneInputV1, raw), policy = enterpriseCommercialPolicyV2, prices = policy.sizes[input.size];
  const licence = input.offer === "fixed_price" ? prices.fixedPricePence
    : input.band === "opening" ? prices.openingLicencePence : prices.standardLicencePence;
  const links = BigInt(input.systemLinks) * BigInt(policy.systemLinkPencePerYear);
  const credit = input.paidTrial ? BigInt(policy.trialPence) : 0n;
  return Object.freeze({
    version: "enterprise-year-one.v1" as const, policyVersion: policy.version, offer: input.offer, size: input.size,
    licence: money(licence), setup: money(prices.setupPence), systemLinks: moneyFromBigInt(links), trialCredit: moneyFromBigInt(credit),
    total: moneyFromBigInt(BigInt(licence) + BigInt(prices.setupPence) + links - credit),
    shareCap: input.offer === "fixed_price" ? null : moneyFromBigInt(BigInt(licence) * BigInt(policy.shareCapLicenceMultiple)),
    chargeAuthorized: false as const,
  });
}

/**
 * The starting level as it comes from the baseline method (ENT-9A): net extras value per job, unrounded.
 * An incomplete or uncomputable level is never guessed or treated as zero, because zero would charge on every extra.
 */
export const enterpriseStartingLevelV1 = z.discriminatedUnion("status", [
  z.object({ status: z.literal("complete"), unit: z.literal("pence_per_job"), knownExact: exactPenceV1, unknownValues: z.literal(0) }).strict(),
  z.object({ status: z.literal("incomplete"), unit: z.literal("pence_per_job"), knownExact: exactPenceV1, unknownValues: z.number().int().positive() }).strict(),
  z.object({ status: z.literal("not_computable"), unit: z.literal("pence_per_job"), knownExact: z.null(), unknownValues: z.number().int().nonnegative() }).strict(),
]);

export const enterpriseRecoveryShareInputV1 = z.object({
  version: z.literal("enterprise-recovery-share-input.v1"),
  /** The licence for this contract year; the cap follows it. */
  licencePence: pence.refine(v => v > 0),
  startingLevel: enterpriseStartingLevelV1,
  /** Jobs counted so far this contract year. Both sums below cover exactly these jobs, so like is compared with like. */
  jobs: z.number().int().min(0).max(1_000_000),
  /** Every extra on those jobs the firm has been paid for, whoever logged it, net of refunds. */
  paidExtrasNet: exactPenceV1,
  /** The part of it that came through Complete Works: site-raised or app-found, approved, billed and paid, undisputed. */
  paidRecoveredNet: exactPenceV1,
  /** Share already posted this contract year, net of earlier reversals. */
  priorNetPostedPence: pence,
  compensatesDerivationId: z.guid({ error: "Invalid uuid" }).nullable(),
}).strict();

const least = (a: ExactPence, b: ExactPence) => compareExactPence(a, b) <= 0 ? a : b;
const none = exactPence(0n);

export type EnterpriseRecoveryShare = Readonly<{
  version: "enterprise-recovery-share.v1"; policyVersion: string;
  startingLevel: ExactPence; aboveStartingLevel: ExactPence; shareable: ExactPence;
  uncappedShare: Money; shareCap: Money; capped: boolean; cumulativeShare: Money; postingDelta: Money; chargeAuthorized: false;
}>;
/**
 * Cumulative for the contract year: 20% of the smaller of (paid extras above the starting level) and (paid extras that
 * came through Complete Works), rounded once, then capped. The second limit keeps office entries and normal extras growth
 * out of the bill, so every charged pound traces to a line the customer can check. A refund, or more jobs raising the
 * starting level, can lower the total; the difference is a linked reversal, never an edit.
 */
export function computeEnterpriseRecoveryShare(raw: unknown): EnterpriseRecoveryShare {
  const input = parse(enterpriseRecoveryShareInputV1, raw), policy = enterpriseCommercialPolicyV2;
  if (input.startingLevel.status !== "complete") throw new EnterpriseRecoveryShareError("STARTING_LEVEL_REQUIRED");
  const level = input.startingLevel.knownExact;
  return bounded(() => {
    const perJob = parseExactPence(level), paid = parseExactPence(input.paidExtrasNet), recovered = parseExactPence(input.paidRecoveredNet);
    if (perJob.numerator < 0n || paid.numerator < 0n || recovered.numerator < 0n || compareExactPence(recovered, paid) > 0)
      throw new EnterpriseRecoveryShareError("INVALID_INPUT");
    const startingLevel = multiplyExactPence(perJob, exactPence(BigInt(input.jobs)));
    const difference = addExactPence(exactPence(paid.numerator, paid.denominator), exactPence(-startingLevel.numerator, startingLevel.denominator));
    const aboveStartingLevel = difference.numerator > 0n ? difference : none;
    const shareable = least(aboveStartingLevel, exactPence(recovered.numerator, recovered.denominator));
    // Reuses the shared fee kernel for the one rounding step; the cap is applied to whole pence afterwards.
    const uncappedShare = calculateCumulativeFee({ version: "cumulative-fee.v1",
      rate: { version: "fee-rate.v1", policyVersion: policy.version,
        numerator: policy.shareRate.numerator.toString(), denominator: policy.shareRate.denominator.toString() },
      cumulativeQualifyingPrincipal: serializeExactPence(shareable), priorNetPostedPence: 0,
      priorPolicyVersion: policy.version, compensatesDerivationId: null }).cumulativeFee;
    const shareCap = moneyFromBigInt(BigInt(input.licencePence) * BigInt(policy.shareCapLicenceMultiple));
    const capped = uncappedShare.pence > shareCap.pence;
    const cumulativeShare = capped ? shareCap : uncappedShare;
    const postingDelta = moneyFromBigInt(BigInt(cumulativeShare.pence) - BigInt(input.priorNetPostedPence));
    if (postingDelta.pence < 0 && input.compensatesDerivationId === null) throw new EnterpriseRecoveryShareError("COMPENSATION_LINK_REQUIRED");
    return Object.freeze({ version: "enterprise-recovery-share.v1" as const, policyVersion: policy.version,
      startingLevel, aboveStartingLevel, shareable, uncappedShare, shareCap, capped, cumulativeShare, postingDelta, chargeAuthorized: false as const });
  });
}
