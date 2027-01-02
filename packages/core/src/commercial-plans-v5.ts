import { z } from "zod";
import { addWorkCalendarDays, londonWorkDateV1 } from "./job-work-timing.js";
import { money, moneyFromBigInt } from "./money.js";
import { divideRounded } from "./rational.js";

/**
 * D09 v5: a flat price for the company. Nothing here reads a job, a quote's value, a finding, a fee or a payment, so no
 * number of live jobs can change a bill. Every result is hypothetical until D09, D05 and D02 are approved.
 */
export class CommercialPlanError extends Error {
  constructor(readonly code: "INVALID_COMMERCIAL_PLAN_INPUT") {
    super(code);
    this.name = "CommercialPlanError";
  }
}
function parse<T>(schema: z.ZodType<T, unknown>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new CommercialPlanError("INVALID_COMMERCIAL_PLAN_INPUT");
  return result.data;
}
function shiftDays(date: string, days: number): string {
  try { return addWorkCalendarDays(date, days); } catch { throw new CommercialPlanError("INVALID_COMMERCIAL_PLAN_INPUT"); }
}

/** Principal pence excluding VAT. `people` is the most people working in the company, the owner included. */
export const commercialPlanPolicyV5 = Object.freeze({
  version: "subscription_pricing_policy_v5" as const,
  status: "proposed" as const,
  currency: "GBP" as const,
  Solo: Object.freeze({ people: 1, openingMonthlyPence: 3900, standardMonthlyPence: 4900 }),
  Team: Object.freeze({ people: 5, openingMonthlyPence: 9900, standardMonthlyPence: 14900 }),
  Firm: Object.freeze({ people: 15, openingMonthlyPence: 17900, standardMonthlyPence: 24900 }),
  /** A year costs ten months. */
  monthsChargedPerYear: 10,
  /** First customers keep the opening price this long. */
  openingPriceMonths: 12,
  freeQuotesPerMonth: 3,
});
export const commercialPlanV5 = z.enum(["Solo", "Team", "Firm"]);
export type CommercialPlanV5 = z.infer<typeof commercialPlanV5>;
export const commercialPriceBandV5 = z.enum(["opening", "standard"]);
export type CommercialPriceBandV5 = z.infer<typeof commercialPriceBandV5>;

const monthlyPence = (plan: CommercialPlanV5, band: CommercialPriceBandV5): number =>
  band === "opening" ? commercialPlanPolicyV5[plan].openingMonthlyPence : commercialPlanPolicyV5[plan].standardMonthlyPence;

export function commercialPlanCatalogueV5(rawBand: unknown) {
  const band = parse(commercialPriceBandV5, rawBand);
  return Object.freeze(commercialPlanV5.options.map(plan => Object.freeze({
    policyVersion: commercialPlanPolicyV5.version, status: commercialPlanPolicyV5.status, plan, band,
    people: commercialPlanPolicyV5[plan].people,
    monthly: money(monthlyPence(plan, band)),
    annual: money(monthlyPence(plan, band) * commercialPlanPolicyV5.monthsChargedPerYear),
  })));
}

/** The smallest plan that fits, or null above 15 people: those companies talk to us about Enterprise. Never a block. */
export function commercialPlanForPeople(raw: unknown): CommercialPlanV5 | null {
  const people = parse(z.number().int().safe().positive(), raw);
  return commercialPlanV5.options.find(plan => people <= commercialPlanPolicyV5[plan].people) ?? null;
}

/** Same day of the month `months` later, clamped to the month's end (29 February becomes 28 February). */
function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const target = year * 12 + month - 1 + months;
  const lastDay = new Date("2000-01-01T00:00:00.000Z");
  lastDay.setUTCFullYear(Math.floor(target / 12), (target % 12) + 1, 0);
  const result = `${String(Math.floor(target / 12)).padStart(4, "0")}-${String((target % 12) + 1).padStart(2, "0")}-${
    String(Math.min(day, lastDay.getUTCDate())).padStart(2, "0")}`;
  return parse(londonWorkDateV1, result);
}

export const commercialPriceTermsV5 = z.object({
  /** London date the company first accepted a paid plan. */
  firstAcceptedOn: londonWorkDateV1,
  /** London date the standard price opens to new customers (phone apps and card payments live), or null while it has not. */
  standardPriceFrom: londonWorkDateV1.nullable(),
}).strict().readonly();
/**
 * A company that accepted before the standard price opened keeps the opening price for 12 months. After that it pays the
 * standard price only once that price has opened.
 */
export function commercialPriceBandOn(rawTerms: unknown, rawDate: unknown): CommercialPriceBandV5 {
  const terms = parse(commercialPriceTermsV5, rawTerms), date = parse(londonWorkDateV1, rawDate);
  if (date < terms.firstAcceptedOn) throw new CommercialPlanError("INVALID_COMMERCIAL_PLAN_INPUT");
  if (terms.standardPriceFrom === null || date < terms.standardPriceFrom) return "opening";
  if (terms.firstAcceptedOn >= terms.standardPriceFrom) return "standard";
  return date < addMonths(terms.firstAcceptedOn, commercialPlanPolicyV5.openingPriceMonths) ? "opening" : "standard";
}

export const commercialPlanPeriodV5 = z.object({
  version: z.literal("commercial-plan-period.v5"),
  environment: z.enum(["synthetic_demo", "pilot_no_charge"]),
  policyVersion: z.literal(commercialPlanPolicyV5.version),
  terms: commercialPriceTermsV5,
  /** London date billing first started. Every billing date is counted from it, so a 31st comes back after a short month. */
  billingStartedOn: londonWorkDateV1,
  startDate: londonWorkDateV1, endDateExclusive: londonWorkDateV1,
  /** One entry for every London day of the month. `free` covers the first job; `annualPrepaid` was paid for the year. */
  days: z.array(z.object({
    date: londonWorkDateV1, plan: commercialPlanV5, cover: z.enum(["monthly", "annual_prepaid", "free"]),
  }).strict().readonly()).min(28).max(31).readonly(),
}).strict().readonly();

/**
 * The billing month that starts on `startDate`: the same day next month, or that month's last day when it is shorter.
 * Billing from 31 January therefore runs 31 January, 28 February, 31 March. A date that is not a billing date refuses.
 */
function billingMonthEnd(billingStartedOn: string, startDate: string): string {
  const monthOf = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const months = monthOf(startDate) - monthOf(billingStartedOn);
  if (months < 0 || addMonths(billingStartedOn, months) !== startDate) throw new CommercialPlanError("INVALID_COMMERCIAL_PLAN_INPUT");
  return addMonths(billingStartedOn, months + 1);
}

/**
 * One month's price: each day costs a share of that day's plan, and the total is rounded once, half to even. A move to a
 * bigger plan part-way through is therefore charged by the day. A smaller plan can only start on a billing date.
 */
export function computeCommercialPlanPeriod(raw: unknown) {
  const input = parse(commercialPlanPeriodV5, raw);
  if (input.days.some((day, index) => day.date !== shiftDays(input.startDate, index))
    || input.endDateExclusive !== shiftDays(input.startDate, input.days.length)
    || input.endDateExclusive !== billingMonthEnd(input.billingStartedOn, input.startDate)
    || input.days.some((day, index) => index > 0
      && commercialPlanPolicyV5[day.plan].people < commercialPlanPolicyV5[input.days[index - 1]!.plan].people)) {
    throw new CommercialPlanError("INVALID_COMMERCIAL_PLAN_INPUT");
  }
  const denominator = BigInt(input.days.length);
  let total = 0n;
  let maximum = 0;
  const parts = new Map<string, { plan: CommercialPlanV5; band: CommercialPriceBandV5; numerator: bigint; days: number }>();
  for (const day of input.days) {
    if (day.cover !== "monthly") continue;
    const band = commercialPriceBandOn(input.terms, day.date), price = monthlyPence(day.plan, band);
    const part = parts.get(`${day.plan}:${band}`) ?? { plan: day.plan, band, numerator: 0n, days: 0 };
    part.numerator += BigInt(price);
    part.days += 1;
    parts.set(`${day.plan}:${band}`, part);
    total += BigInt(price);
    maximum = Math.max(maximum, price);
  }
  const principal = moneyFromBigInt(divideRounded(total, denominator, "half_even"));
  // Largest remainder keeps the lines adding up to the one rounded total.
  const lines = [...parts.entries()].map(([key, part]) => ({ key, ...part, pence: part.numerator / denominator }));
  let left = BigInt(principal.pence) - lines.reduce((sum, line) => sum + line.pence, 0n);
  for (const line of [...lines].sort((a, b) => Number(b.numerator % denominator - a.numerator % denominator) || (a.key < b.key ? -1 : 1))) {
    if (left <= 0n) break;
    line.pence += 1n;
    left -= 1n;
  }
  return Object.freeze({
    version: "commercial-plan-period-result.v5" as const, policyVersion: input.policyVersion, environment: input.environment,
    hypothetical: true as const, realExternalActions: 0 as const,
    startDate: input.startDate, endDateExclusive: input.endDateExclusive, principal, maximum: money(maximum),
    lines: Object.freeze(lines.map(line => Object.freeze({ plan: line.plan, band: line.band, days: line.days, amount: moneyFromBigInt(line.pence) }))),
  });
}

export const freeQuoteAllowanceV5 = z.object({
  version: z.literal("free-quote-allowance.v5"),
  paidPlan: z.boolean(),
  /** True when this only sends a changed version of a quote the customer already has: that is not another quote. */
  changedVersion: z.boolean(),
  /** Different quotes first sent this London calendar month, the free first job's own quote included. */
  quotesSentThisMonth: z.number().int().safe().nonnegative(),
}).strict().readonly();
/**
 * Whether this quote can be sent for free. The monthly limit applies from the start, so a first job that is never finished
 * cannot keep a company quoting free for good. A refusal is never a charge.
 */
export function freeQuoteAllowance(raw: unknown) {
  const input = parse(freeQuoteAllowanceV5, raw);
  if (input.paidPlan) return Object.freeze({ allowed: true, limited: false, left: null });
  const left = Math.max(0, commercialPlanPolicyV5.freeQuotesPerMonth - input.quotesSentThisMonth);
  return Object.freeze({ allowed: input.changedVersion || left > 0, limited: true, left });
}
