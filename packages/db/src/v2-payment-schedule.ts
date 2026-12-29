import { z } from "zod";
import { money, multiplyRatio, parsePoundsToPence } from "@jobguard/core";

const decimal = z.string().max(20).regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/u);
export const paymentStageV1 = z.strictObject({
  label: z.string().trim().min(1).max(100),
  split: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("percentage"), value: decimal }),
    z.strictObject({ kind: z.literal("fixed"), value: decimal }),
  ]),
  trigger: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("acceptance") }),
    // Desktop Codex P1: year 0000 passes ISO but PostgreSQL can't cast it, which would leave the schedule unreadable.
    z.strictObject({ kind: z.literal("date"), date: z.iso.date().refine(date => !date.startsWith("0000-")) }),
    z.strictObject({ kind: z.literal("task"), scopeItemId: z.uuid(), taskKey: z.string().min(1).max(40) }),
  ]),
});
export const paymentScheduleSetV1 = z.strictObject({
  version: z.literal("payment-schedule-set.v1"), commandId: z.uuid(), jobId: z.uuid(),
  quoteRevisionId: z.uuid(), expectedVersion: z.number().int().min(0).max(2_147_483_647),
  stages: z.array(paymentStageV1).min(1).max(20),
});
export const paymentScheduleTaskDoneV1 = z.strictObject({
  version: z.literal("payment-schedule-task-done.v1"), commandId: z.uuid(), jobId: z.uuid(),
  quoteRevisionId: z.uuid(), expectedVersion: z.number().int().min(1).max(2_147_483_647),
  scopeItemId: z.uuid(), taskKey: z.string().min(1).max(40),
  // PS-04: an approved extra's task names the approved revision the builder was shown. A later approval (an extra
  // that grew) makes it stale, so the confirmation is refused rather than freezing money for work never confirmed.
  variationRevisionId: z.uuid().optional(),
});
// V2-K5B-1: a draft of a deposit or stage invoice, made from the stage's frozen row. Never issued or sent.
export const stageDraftCommandV1 = z.strictObject({
  version: z.literal("v2-stage-draft-command.v1"), commandId: z.uuid(), quoteRevisionId: z.uuid(),
  stageIndex: z.number().int().min(0).max(19),
});
export const stageDraftWithdrawCommandV1 = z.strictObject({
  version: z.literal("v2-stage-draft-withdraw-command.v1"), commandId: z.uuid(), quoteRevisionId: z.uuid(),
  stageIndex: z.number().int().min(0).max(19),
  draftNo: z.number().int().min(1).max(1000), reason: z.string().trim().min(1).max(200),
});
export type PaymentStage = z.infer<typeof paymentStageV1>;
export type PaymentScheduleSet = z.infer<typeof paymentScheduleSetV1>;
export class PaymentScheduleError extends Error {
  constructor(readonly code: "SCHEDULE_INVALID" | "SCHEDULE_STALE" | "SCHEDULE_REPLAY_CONFLICT" |
    "SCHEDULE_ACCEPTANCE_REQUIRED" | "SCHEDULE_BUILDER_REQUIRED" | "STAGE_NOT_DUE" | "STAGE_DRAFT_LIVE" |
    "STAGE_DRAFT_NOT_FOUND" | "STAGE_DRAFT_COMMAND_CONFLICT" | "SCHEDULE_RECONCILE_CONFLICT") { super(code); }
}
export const pounds = (pence: number) => {
  const exact = BigInt(money(pence).pence);
  const absolute = exact < 0n ? -exact : exact;
  return `${exact < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

/**
 * Every entered split is honoured or the schedule is refused; nothing is capped or silently replaced.
 * Fixed stages take their exact amount. Percentage stages share what the fixed stages leave, must add up to
 * exactly 100%, and the last percentage stage takes the half-even rounding pennies. With no percentage stage the
 * fixed amounts must add up to the total exactly.
 */
export function initialStageAmounts(total: number, stages: PaymentStage[]): number[] {
  money(total);
  if (total < 0 || !stages.length) throw new PaymentScheduleError("SCHEDULE_INVALID");
  const values = stages.map(stage => parsePoundsToPence(stage.split.value));
  const fixed = stages.reduce((sum, stage, index) => sum + (stage.split.kind === "fixed" ? values[index]! : 0), 0);
  const percentages = stages.flatMap((stage, index) => stage.split.kind === "percentage" ? [index] : []);
  if (values.some(value => value < 0) || fixed > total) throw new PaymentScheduleError("SCHEDULE_INVALID");
  if (percentages.length ? percentages.reduce((sum, index) => sum + values[index]!, 0) !== 10000 : fixed !== total) {
    throw new PaymentScheduleError("SCHEDULE_INVALID");
  }
  const rest = total - fixed;
  // The rounding remainder goes to the last stage with a share, never to an agreed 0% stage (desktop Codex P2 at
  // 11863085: £100.02 split 25/25/25/25/0 gave the 0% stage 2p).
  const last = percentages.filter(index => values[index]! > 0).at(-1);
  let remaining = rest;
  const amounts = stages.map((stage, index) => {
    if (stage.split.kind === "fixed") return values[index]!;
    if (index === last) return remaining;
    // The percentages add up to 100%, so this only trims a rounding penny the earlier stages already took.
    const amount = Math.min(remaining, Number(multiplyRatio(BigInt(rest), BigInt(values[index]!), 10000n, "half_even")));
    remaining -= amount;
    return amount;
  });
  if (amounts.reduce((sum, amount) => sum + amount, 0) !== total) throw new PaymentScheduleError("SCHEDULE_INVALID");
  return amounts;
}
export type ScheduleFact = { at: string; kind: "due"; index: number } |
  { at: string; kind: "extra" | "prior_extra"; variationId: string; pence: number; approvalId?: string };
/** K5A-2: a stage frozen when it became due. Without amountPence it is being frozen now and takes the replayed amount. */
export type FrozenStage = { index: number; at: string; countedApprovalIds: readonly string[]; amountPence?: number | undefined };

type Placed = { slot: number; frozenEvent: boolean; fact: ScheduleFact | { kind: "frozen"; at: string; index: number; amountPence?: number | undefined } };

/**
 * Order the facts. Frozen rows come first: each approval goes just before the first frozen row that counted it
 * (condition 2), and an approval no frozen row counted goes after every frozen due fact, whatever its created_at.
 * Only approvals no frozen row counts, and unfrozen due facts (date stages, or K5A rows from before 2139), use time.
 */
function orderFacts(facts: ScheduleFact[], frozen: FrozenStage[], now: string) {
  const rows = [...frozen].sort((a, b) => a.at.localeCompare(b.at) || a.index - b.index);
  const frozenIndexes = new Set(rows.map(row => row.index));
  const placed: Placed[] = rows.map((row, slot) => ({ slot, frozenEvent: true,
    fact: { kind: "frozen", at: row.at, index: row.index, amountPence: row.amountPence } }));
  for (const fact of facts) {
    if (fact.at > now) continue;
    if (fact.kind === "due" && frozenIndexes.has(fact.index)) continue;
    let slot: number;
    if (fact.kind === "extra" && fact.approvalId) {
      const first = rows.findIndex(row => row.countedApprovalIds.includes(fact.approvalId!));
      slot = first >= 0 ? first : rows.length;
    } else {
      // Unfrozen facts fall between frozen rows by time.
      slot = rows.filter(row => row.at <= fact.at).length;
    }
    placed.push({ slot, frozenEvent: false, fact });
  }
  return placed.sort((a, b) => a.slot - b.slot || Number(a.frozenEvent) - Number(b.frozenEvent) ||
    a.fact.at.localeCompare(b.fact.at) || (a.fact.kind === b.fact.kind ? 0 : a.fact.kind === "due" ? -1 : 1))
    .map(item => item.fact);
}

/**
 * The approvals the replay places before this stage's due fact, as the screen shows it now. A stage frozen now counts
 * exactly these, so freezing never moves an approval ahead of an earlier freeze (desktop Codex P1 on the K5 train:
 * a date stage drafted late must not count an approval that an earlier-frozen task stage was placed before).
 */
export function approvalsBeforeDue(facts: ScheduleFact[], frozen: FrozenStage[], now: string, index: number) {
  const ids: string[] = [];
  for (const fact of orderFacts(facts, frozen, now)) {
    if (fact.kind === "due" && fact.index === index) return ids;
    if (fact.kind === "extra" && fact.approvalId) ids.push(fact.approvalId);
  }
  throw new PaymentScheduleError("SCHEDULE_STALE");
}

/** Replay server facts in order. Due stages are fixed even if nobody opened the page; frozen stages keep their stored amount. */
export function replayPaymentSchedule(total: number, stages: PaymentStage[], facts: ScheduleFact[], now: string,
  frozen: FrozenStage[] = []) {
  const amounts = initialStageAmounts(total, stages);
  const agreed = [...amounts];
  const due = stages.map(() => false);
  const allocations = stages.map(() => new Map<string, number>());
  const variations = new Map<string, number>();
  const priorVariations = new Map<string, number>();
  let extras = 0;
  let unallocated = 0;
  // Share a change across the planned stages; an omission cannot reduce a stage already due. An omission larger than
  // what is planned takes the planned stages to nothing and carries only the rest, so no stage can be drafted for more
  // than is left to bill (desktop Codex P1: £50 due, £50 planned, an £80 omission leaves £0 planned and -£30 unscheduled).
  // The carried balance goes into the next change, so a later addition first offsets it.
  const share = (delta: number) => {
    const planned = amounts.map((_, index) => index).filter(index => !due[index]);
    // Weights are always the agreed amounts, never the current ones: rounding a near-total omission leaves pennies
    // (0p and 1p) that would otherwise steer every later change (desktop Codex P1 at 11863085: revising a £99.99
    // omission on two £50 stages to 1p must restore £49.99/£50.00, not £0 and £99.99; and at 00e49e81: revising an
    // £80 omission on two £40 stages to £20 restores £30 to each).
    const current = planned.reduce((sum, index) => sum + amounts[index]!, 0);
    const weights = agreed;
    const weight = planned.reduce((sum, index) => sum + weights[index]!, 0);
    // The rounding remainder goes to the last stage with a share, so an agreed 0% stage never receives money.
    const last = planned.reduce((found, index, position) => weights[index]! > 0 ? position : found, planned.length - 1);
    const change = money(unallocated + delta).pence;
    // PS-06 (desktop Codex P2 at 45f4d78c): a change of no money (a description-only revision, or an addition that
    // only clears a carried shortfall) leaves every planned stage exactly as it is. Re-sharing the same total over the
    // stages still planned would move rounding pennies from one stage to another.
    if (change === 0) { unallocated = 0; return; }
    const target = money(current + change).pence;
    // Desktop Codex P1 at 297ca189: when every planned stage was agreed at nothing (a 0% completion after a 100%
    // deposit), a change has no agreed share to follow, so it is carried as unscheduled, never put on a 0% stage.
    if (!planned.length || weight === 0) { unallocated = change; return; }
    if (target < 0) {
      for (const index of planned) amounts[index] = 0;
      unallocated = target;
      return;
    }
    unallocated = 0;
    let prefix = 0n;
    let assigned = 0;
    planned.forEach((index, position) => {
      prefix += BigInt(weights[index]!);
      const cumulative = position >= last ? target : weight === 0 ? 0 :
        Number(multiplyRatio(BigInt(target), prefix, BigInt(weight), "half_even"));
      amounts[index] = cumulative - assigned;
      assigned = cumulative;
    });
  };
  for (const fact of orderFacts(facts, frozen, now)) {
    if (fact.kind === "due") { due[fact.index] = true; continue; }
    if (fact.kind === "frozen") {
      due[fact.index] = true;
      // The stored amount is final. Any difference stays in the job total through the remaining stages.
      if (fact.amountPence !== undefined && fact.amountPence !== amounts[fact.index]) {
        const difference = money(amounts[fact.index]! - fact.amountPence).pence;
        amounts[fact.index] = fact.amountPence;
        share(difference);
      }
      continue;
    }
    if (fact.kind === "prior_extra") { priorVariations.set(fact.variationId, fact.pence); continue; }
    const delta = money(fact.pence).pence - (variations.get(fact.variationId) ?? 0);
    variations.set(fact.variationId, fact.pence);
    extras = money(extras + delta).pence;
    // Counted approvals order the replay. Only the pennies actually shared into this stage
    // belong on its draft, net of any revisions to the same extra.
    const previous = [...amounts];
    share(delta);
    if (delta === 0) continue; // Re-rounding the remaining stages isn't a share of a free change.
    amounts.forEach((amount, index) => {
      if (amount === previous[index]) return;
      const stage = allocations[index]!;
      const net = (stage.get(fact.variationId) ?? 0) + (amount - previous[index]!);
      if (net === 0) stage.delete(fact.variationId);
      else stage.set(fact.variationId, net);
    });
  }
  const before = [...priorVariations.values()].reduce((sum, pence) => money(sum + pence).pence, 0);
  return { amounts, due, allocations, extrasBeforeSchedule: before, extrasSinceSchedule: extras, unscheduledExtras: unallocated };
}

export function projectPaymentSchedule(total: number, stages: PaymentStage[], facts: ScheduleFact[], now: string,
  frozen: FrozenStage[] = []) {
  const result = replayPaymentSchedule(total, stages, facts, now, frozen);
  const frozenIndexes = new Set(frozen.map(row => row.index));
  return { allocations: result.allocations, stages: stages.map((stage, index) => ({ ...stage, amount: pounds(result.amounts[index]!),
    status: result.due[index] ? "due" as const : "planned" as const, frozen: frozenIndexes.has(index) })),
  extrasBeforeSchedule: pounds(result.extrasBeforeSchedule),
  extrasSinceSchedule: pounds(result.extrasSinceSchedule), unscheduledExtras: pounds(result.unscheduledExtras) };
}
