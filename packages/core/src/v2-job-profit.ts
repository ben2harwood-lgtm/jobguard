import { z } from "zod";
import { MAX_MONEY_PENCE, moneyFromBigInt } from "./money.js";
import { divideRounded } from "./rational.js";
import { formatRecoveryMessagePounds } from "./recovery-message.js";

// Money is the shared { pence, currency } shape (AGENTS.md 5.5), signed for omissions, credits and overspend.
const signedMoney = z.object({ pence: z.number().int().safe().min(-MAX_MONEY_PENCE).max(MAX_MONEY_PENCE), currency: z.literal("GBP") }).strict();
// Only the percentage is a decimal string.
const percentText = z.string().regex(/^-?(?:0|[1-9]\d*)\.\d{2}$/u);
export const v2JobProfitV1 = z.object({
  version: z.literal("v2-job-profit.v1"), currency: z.literal("GBP"), taxBasis: z.literal("ex-VAT"),
  quoted: signedMoney.nullable(), approvedExtras: signedMoney, jobTotal: signedMoney.nullable(),
  recordedCosts: signedMoney, leftInBudget: signedMoney.nullable(), spentPercent: percentText.nullable(),
  notice: z.literal("Costs recorded so far only."), summary: z.string(),
  // Q129 (DF-4): present only when the plan assigns crew to dated tasks. An estimate from the builder's own day-rates,
  // never a recorded cost, so it is kept apart from recordedCosts and leftInBudget.
  expectedLabour: z.object({ cost: signedMoney, crewDays: z.number().int().min(1), unratedCrewDays: z.number().int().min(0) })
    .strict().optional(),
  // Q130B (K10): present only when the materials list was costed from the job's current accepted quote revision (DF-5).
  // The price book's cost for the priced lines, an estimate kept apart from recordedCosts and leftInBudget like labour.
  expectedMaterials: z.object({ cost: signedMoney, pricedLines: z.number().int().min(0), uncostedLines: z.number().int().min(0) })
    .strict().optional(),
}).strict();
export type V2JobProfit = z.infer<typeof v2JobProfitV1>;

function fixed(value: bigint): string {
  const sign = value < 0n ? "-" : "", absolute = value < 0n ? -value : value;
  return `${sign}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, "0")}`;
}
const asMoney = (value: bigint) => ({ pence: moneyFromBigInt(value).pence as number, currency: "GBP" as const });
function pounds(value: bigint): string {
  const checked = moneyFromBigInt(value).pence;
  return `${checked < 0 ? "-" : ""}£${formatRecoveryMessagePounds(Math.abs(checked))}`;
}

export type V2ExpectedLabour = { costPence: bigint; crewDays: number; unratedCrewDays: number };
type PlannedTask = { assigneeRef?: string | null; scheduledDate?: string | null };

/**
 * Q129 (DF-4): the plan's assigned crew-days, each counted once per crew record per date however many tasks share it,
 * priced at that crew record's current day-rate (whole pence). A crew-day with no rate is counted as unrated, never
 * as zero. Tasks without both a crew record and a date assign no day.
 */
export function v2ExpectedLabour(tasks: readonly PlannedTask[], dayRatePence: ReadonlyMap<string, string>): V2ExpectedLabour {
  const days = new Set<string>();
  for (const task of tasks) {
    if (task.assigneeRef && task.scheduledDate) days.add(`${task.assigneeRef.toLowerCase()}/${task.scheduledDate}`);
  }
  let cost = 0n, unrated = 0;
  for (const day of days) {
    const rate = dayRatePence.get(day.slice(0, day.indexOf("/")));
    if (rate === undefined) unrated += 1;
    else cost = BigInt(moneyFromBigInt(cost + BigInt(moneyFromBigInt(BigInt(rate)).pence)).pence);
  }
  return { costPence: cost, crewDays: days.size, unratedCrewDays: unrated };
}

/** Q130B: DF-5's seed of the current accepted revision: the summed cost of its costed lines and how many it couldn't cost. */
export type V2ExpectedMaterials = { costPence: bigint; pricedLines: number; uncostedLines: number };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Stored net pence only. No findings, forecast or tax recalculation; expected labour is a separate, named estimate. */
export function v2JobProfit(quotedPence: string | null, extrasPence: string, costsPence: string, labour?: V2ExpectedLabour,
  materials?: V2ExpectedMaterials): V2JobProfit {
  const checked = (value: string) => BigInt(moneyFromBigInt(BigInt(value)).pence);
  const quoted = quotedPence === null ? null : checked(quotedPence);
  const extras = checked(extrasPence), costs = checked(costsPence);
  const total = quoted === null ? null : checked((quoted + extras).toString());
  const priced = quoted !== null && quoted > 0n && total !== null && total > 0n;
  const left = priced ? checked((total - costs).toString()) : null;
  const percent = priced ? fixed(divideRounded(costs * 10_000n, total, "half_even")) : null;
  const planned = labour && labour.crewDays > 0 ? labour : null;
  const labourText = planned
    ? ` Expected labour from the plan: ${pounds(planned.costPence)} for ${plural(planned.crewDays - planned.unratedCrewDays, "crew-day")} at your day rates${
      planned.unratedCrewDays ? `; ${plural(planned.unratedCrewDays, "crew-day")} with no day rate yet ${planned.unratedCrewDays === 1 ? "is" : "are"} not counted` : ""
    }. This is an estimate, not a recorded cost.`
    : "";
  const costed = materials && materials.pricedLines + materials.uncostedLines > 0 ? materials : null;
  const materialsCost = costed ? checked(costed.costPence.toString()) : 0n;
  const materialsText = costed
    ? ` Expected materials from the accepted quote: ${pounds(materialsCost)} for ${plural(costed.pricedLines, "priced line")} at your price book's cost${
      costed.uncostedLines ? `; ${plural(costed.uncostedLines, "line")} with no known cost ${costed.uncostedLines === 1 ? "is" : "are"} not counted` : ""
    }. This is an estimate, not a recorded cost.`
    : "";
  return v2JobProfitV1.parse({ version: "v2-job-profit.v1", currency: "GBP", taxBasis: "ex-VAT",
    quoted: quoted === null ? null : asMoney(quoted), approvedExtras: asMoney(extras),
    jobTotal: total === null ? null : asMoney(total), recordedCosts: asMoney(costs),
    leftInBudget: left === null ? null : asMoney(left), spentPercent: percent,
    notice: "Costs recorded so far only.",
    summary: (priced
      ? `Quoted ${pounds(quoted)}, approved extras ${pounds(extras)}, job total ${pounds(total)}, recorded costs so far ${pounds(costs)} (${percent}% spent so far), ${pounds(left!)} left in the budget. All figures ex-VAT.`
      : quoted !== null && quoted > 0n && total !== null
        ? `Quoted ${pounds(quoted)}, approved extras ${pounds(extras)}, job total ${pounds(total)}. With no job total above zero there is no budget to measure. Recorded costs so far ${pounds(costs)} (ex-VAT).`
        : `No accepted price yet. Recorded costs so far ${pounds(costs)} (ex-VAT).`) + labourText + materialsText,
    ...(planned ? { expectedLabour: { cost: asMoney(planned.costPence), crewDays: planned.crewDays, unratedCrewDays: planned.unratedCrewDays } } : {}),
    ...(costed ? { expectedMaterials: { cost: asMoney(materialsCost), pricedLines: costed.pricedLines, uncostedLines: costed.uncostedLines } } : {}),
  });
}
