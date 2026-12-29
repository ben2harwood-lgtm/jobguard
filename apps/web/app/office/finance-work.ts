import { z } from "zod";
import { compareExactPence, exactPence, exactPenceV1, extraWorkStatesV1, parseExactPence, sumExactPence, type ExactPence } from "@jobguard/core";

/** The fields this home shows from the two reads finance already has. Anything else in an answer is ignored. */
export const financeListV1 = z.object({
  version: z.literal("extra-work-list.v1"),
  items: z.array(z.object({
    jobId: z.string(), orderReference: z.string(), state: z.enum(extraWorkStatesV1), balance: exactPenceV1.nullable(),
    approvedNetPence: z.number().int().positive().nullable(), onClientOrder: z.boolean(),
  })),
  unreadable: z.array(z.unknown()),
});
const counted = z.object({ count: z.number().int().nonnegative() }).nullable();
export const financeExceptionsV2 = z.object({
  version: z.literal("connector-exceptions.v2"), billingHeld: counted, quarantine: counted, deliveries: counted, inboundRejected: counted,
});
export type FinanceList = z.infer<typeof financeListV1>;
export type FinanceExceptions = z.infer<typeof financeExceptionsV2>;

/** `total` is null when no amount is known at all; `missing` counts the extras whose amount could not be read. */
export type Money = Readonly<{ total: ExactPence | null; missing: number }>;
export type FinanceJob = Readonly<{ jobId: string; reference: string; count: number; money: Money }>;
export type JobRow = Readonly<{ kind: "bill" | "invoice" | "payment"; count: number; money: Money; jobs: readonly FinanceJob[] }>;
export type FinanceWork = Readonly<{ rows: readonly JobRow[]; exceptions: number; complete: boolean }>;

type Item = FinanceList["items"][number];
const groups: readonly { kind: JobRow["kind"]; states: readonly string[]; amount: (item: Item) => ExactPence | null }[] = [
  { kind: "bill", states: ["approved_not_exported"], amount: approved },
  { kind: "invoice", states: ["exported_not_billed"], amount: approved },
  // What is still owed on the invoice, from the stored allocation, not the approved amount.
  { kind: "payment", states: ["billed_not_paid", "part_paid"], amount: item => item.balance && parseExactPence(item.balance) },
];
function approved(item: Item) { return item.approvedNetPence == null ? null : exactPence(BigInt(item.approvedNetPence)); }

function money(items: readonly Item[], amount: (item: Item) => ExactPence | null): Money {
  const known = items.map(amount).filter(value => value !== null);
  return { total: known.length ? sumExactPence(known) : null, missing: items.length - known.length };
}

/** One row per kind of finance work. A null read means it failed; `exceptions: "hidden"` means this person may not see that list. */
export function financeWork(list: FinanceList | null, exceptions: FinanceExceptions | "hidden" | null): FinanceWork {
  const rows = groups.flatMap(({ kind, states, amount }) => {
    // Work the client put on an order line is never billed as an extra.
    const items = (list?.items ?? []).filter(item => states.includes(item.state) && !(kind !== "payment" && item.onClientOrder));
    if (!items.length) return [];
    const byJob = new Map<string, Item[]>();
    for (const item of items) byJob.set(item.jobId, [...(byJob.get(item.jobId) ?? []), item]);
    const jobs = [...byJob].map(([jobId, own]) => ({ jobId, reference: own[0]!.orderReference, count: own.length, money: money(own, amount) }));
    const size = (job: FinanceJob) => job.money.total ?? exactPence(0n);
    jobs.sort((x, y) => compareExactPence(size(y), size(x)) || y.count - x.count || (x.reference < y.reference ? -1 : 1));
    return [{ kind, count: items.length, money: money(items, amount), jobs }];
  });
  const held = exceptions === null || exceptions === "hidden" ? 0
    : [exceptions.billingHeld, exceptions.quarantine, exceptions.deliveries, exceptions.inboundRejected].reduce((sum, part) => sum + (part?.count ?? 0), 0);
  return { rows, exceptions: held, complete: list !== null && list.unreadable.length === 0 && exceptions !== null };
}
