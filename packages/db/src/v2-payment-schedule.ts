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
    z.strictObject({ kind: z.literal("date"), date: z.iso.date() }),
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
});
// V2-K5B-1: a draft of a deposit or stage invoice, made from the stage's frozen row. Never issued or sent.
// Both commands name the accepted quote revision the screen showed, so a stale tab cannot act on a replacement
// schedule (one schedule per revision, set once).
export const stageDraftCommandV1 = z.strictObject({
  version: z.literal("v2-stage-draft-command.v1"), commandId: z.uuid(), quoteRevisionId: z.uuid(),
  stageIndex: z.number().int().min(0).max(19),
  // The stage amount the screen showed (ex-VAT pounds, as the schedule view gives it); a different frozen amount is stale.
  amount: z.string().regex(/^-?\d{1,9}\.\d{2}$/u),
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
    "STAGE_DRAFT_NOT_FOUND" | "STAGE_DRAFT_COMMAND_CONFLICT") { super(code); }
}
/** One status for both transports (Next route and Nest controller): a stale schedule, a replay conflict, a stage not
 * due, a live draft or a missing draft is a state conflict (409); anything else is a bad request (400). */
export function paymentScheduleStatus(code: string) {
  return /STALE|CONFLICT|NOT_DUE|DRAFT_LIVE|DRAFT_NOT_FOUND/u.test(code) ? 409 : 400;
}
export const pounds = (pence: number) => {
  const exact = BigInt(money(pence).pence);
  const absolute = exact < 0n ? -exact : exact;
  return `${exact < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

/** The last stage is the explicit remainder; the existing half-even kernel owns rounding. */
export function initialStageAmounts(total: number, stages: PaymentStage[]): number[] {
  money(total);
  if (total < 0 || !stages.length) throw new PaymentScheduleError("SCHEDULE_INVALID");
  const percentageOnly = stages.every(stage => stage.split.kind === "percentage");
  if (percentageOnly && stages.reduce((sum, stage) => sum + parsePoundsToPence(stage.split.value), 0) !== 10000) {
    throw new PaymentScheduleError("SCHEDULE_INVALID");
  }
  // Check the exact allocation of the non-final stages before any rounding, so an overallocated split is refused
  // rather than clipped (desktop Codex P1 on the K5 train: £80 fixed + 50% of £100 must not save as £80, £20, £0).
  // In pence x 10000: fixed pence x 10000 + total x percentage basis points must not exceed total x 10000.
  const exact = stages.slice(0, -1).reduce((sum, stage) => {
    const value = BigInt(parsePoundsToPence(stage.split.value));
    return sum + (stage.split.kind === "fixed" ? value * 10000n : BigInt(total) * value);
  }, 0n);
  if (exact > BigInt(total) * 10000n) throw new PaymentScheduleError("SCHEDULE_INVALID");
  // Fixed amounts still to come are reserved first, so a penny of half-even rounding on a percentage stage is taken
  // from that stage, never from a later fixed amount (£100.10 as 15%, 15%, £70.07 and the rest must save).
  const fixedAfter = stages.map((_, index) => stages.slice(index + 1, -1).reduce((sum, later) =>
    sum + (later.split.kind === "fixed" ? parsePoundsToPence(later.split.value) : 0), 0));
  let remaining = total;
  return stages.map((stage, index) => {
    const value = parsePoundsToPence(stage.split.value);
    if (stage.split.kind === "percentage" && value > 10000) throw new PaymentScheduleError("SCHEDULE_INVALID");
    // Math.min only absorbs a penny of half-even rounding; the exact check above already refused any real overallocation.
    const amount = index === stages.length - 1 ? remaining : stage.split.kind === "fixed" ? value :
      Math.min(remaining - fixedAfter[index]!, Number(multiplyRatio(BigInt(total), BigInt(value), 10000n, "half_even")));
    if (amount < 0 || amount > remaining) throw new PaymentScheduleError("SCHEDULE_INVALID");
    remaining -= amount;
    return amount;
  });
}
export type ScheduleFact = { at: string; kind: "due"; index: number } |
  { at: string; kind: "extra" | "prior_extra"; variationId: string; pence: number; approvalId?: string };
/** K5A-2: a stage frozen when it became due. Without amountPence it is being frozen now and takes the replayed amount. */
export type FrozenStage = { index: number; at: string; countedApprovalIds: readonly string[]; amountPence?: number | undefined };

type Placed = { slot: number; frozenEvent: boolean; fact: ScheduleFact | { kind: "frozen"; at: string; index: number; amountPence?: number | undefined } };

/**
 * Order the facts. Frozen rows come first: each approval goes just before the first frozen row that counted it
 * (condition 2), and an approval no frozen row counted goes after every frozen due fact, whatever its created_at.
 * Only approvals no frozen row counts, and unfrozen due facts (date stages, or K5A rows from before 2071), use time.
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
  // Each stage's share of a change is weighed by its planned split, never by its amount after earlier changes: a
  // rounded balance (0p and 1p after a £999.99 omission on £1,000) must not decide where a corrected omission goes
  // (desktop Codex P1 on 107aebfd).
  const base = [...amounts];
  const due = stages.map(() => false);
  const variations = new Map<string, number>();
  // The part of each variation's latest amount that went outside the stages, so a revision reverses it first.
  const outside = new Map<string, number>();
  // Each variation's share of each stage, so a revision keeps what stages since due or frozen already hold of it.
  const held = new Map<string, number[]>();
  const priorVariations = new Map<string, number>();
  let extras = 0;
  let unallocated = 0;
  // Share a change across the planned stages; an omission cannot reduce a stage already due. Returns the part that
  // went outside the stages (all of it, or nothing).
  // Whether a change fits on the planned stages without taking them below nothing.
  const fits = (delta: number) => {
    const planned = amounts.map((_, index) => index).filter(index => !due[index]);
    return planned.length > 0 && money(planned.reduce((sum, index) => sum + amounts[index]!, 0) + delta).pence >= 0;
  };
  const share = (delta: number) => {
    const planned = amounts.map((_, index) => index).filter(index => !due[index]);
    const held = planned.reduce((sum, index) => sum + amounts[index]!, 0);
    const target = money(held + delta).pence;
    if (!planned.length || target < 0) { unallocated = money(unallocated + delta).pence; return delta; }
    // The planned stages' whole new amount is split again by their planned weights, so every revision lands where the
    // corrected change applied directly would. Planned weights of zero fall back to the amounts held now.
    const weights = planned.reduce((sum, index) => sum + base[index]!, 0) > 0 ? base : [...amounts];
    const weight = planned.reduce((sum, index) => sum + weights[index]!, 0);
    let prefix = 0n;
    let assigned = 0;
    planned.forEach((index, position) => {
      prefix += BigInt(weights[index]!);
      const cumulative = position === planned.length - 1 ? target : weight === 0 ? 0 :
        Number(multiplyRatio(BigInt(target), prefix, BigInt(weight), "half_even"));
      amounts[index] = cumulative - assigned;
      assigned = cumulative;
    });
    return 0;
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
    const previous = variations.get(fact.variationId) ?? 0;
    const delta = money(fact.pence).pence - previous;
    // A revision that keeps the approved amount (a new description, say) leaves where that amount sits as it is
    // (desktop Codex P1 on 89fd2f32: re-approving a -£200 omission that waited outside moved it onto the open stage).
    if (variations.has(fact.variationId) && delta === 0) continue;
    variations.set(fact.variationId, fact.pence);
    extras = money(extras + delta).pence;
    // A revision first takes back what its earlier amount put outside the stages (desktop Codex P1 on the K5 train:
    // a £20 omission revised to £5 must leave £5 to draft, not £25), then takes its earlier share back off the stages
    // still planned, and only then shares the full new amount, so it lands where the same amount approved directly
    // would (desktop Codex P1 on 844748a1: a £5 omission revised to £20 leaves the £10 stage whole and £20 outside).
    // The part a stage now due or frozen already holds stays there (desktop Codex P1 on 86329aa0: a £200 extra on a
    // 90/10 schedule revised to £210 after the first stage froze leaves £130 to draft, not £330): only the share
    // still on planned stages is reversed, and the new amount less the fixed part is shared.
    const before = outside.get(fact.variationId) ?? 0;
    const shares = held.get(fact.variationId) ?? amounts.map(() => 0);
    const fixed = shares.reduce((sum, pence, index) => due[index] ? money(sum + pence).pence : sum, 0);
    unallocated = money(unallocated - before).pence;
    const inside = money(previous - before - fixed).pence;
    // The change to the planned stages is worked out against their open balance in one step first (desktop Codex P1
    // on 06b20d92: a £200 extra revised to £210 after a £250 omission left £50 open leaves £60, not £260 and -£200
    // outside). Only when that doesn't fit is the old share reversed and the new amount shared from scratch, so an
    // omission revised past the open stages still lands where it would approved directly.
    const change = money(fact.pence - fixed - inside).pence;
    const ahead = [...amounts];
    let placed: number;
    if (fits(change)) {
      share(change);
      placed = 0;
      held.set(fact.variationId, shares.map((pence, index) => due[index] ? pence : money(pence + amounts[index]! - ahead[index]!).pence));
    } else if (inside !== 0 && !fits(-inside)) {
      // The earlier share can't come off the planned stages either, because other variations have used their balance
      // since. The stages keep it and the whole change waits outside them, so a revision never adds to a stage that
      // still holds its earlier amount (desktop Codex P1 on 3ff23923: a price-neutral revision raised £50 open to £250).
      placed = change;
      unallocated = money(unallocated + placed).pence;
      held.set(fact.variationId, shares);
    } else {
      const reversed = inside === 0 ? 0 : share(-inside);
      const after = [...amounts];
      placed = money(reversed + share(money(fact.pence - fixed).pence)).pence;
      held.set(fact.variationId, shares.map((pence, index) => due[index] ? pence : money(amounts[index]! - after[index]!).pence));
    }
    outside.set(fact.variationId, placed);
  }
  const before = [...priorVariations.values()].reduce((sum, pence) => money(sum + pence).pence, 0);
  return { amounts, due, extrasBeforeSchedule: before, extrasSinceSchedule: extras, unscheduledExtras: unallocated };
}

export function projectPaymentSchedule(total: number, stages: PaymentStage[], facts: ScheduleFact[], now: string,
  frozen: FrozenStage[] = []) {
  const result = replayPaymentSchedule(total, stages, facts, now, frozen);
  const frozenIndexes = new Set(frozen.map(row => row.index));
  return { stages: stages.map((stage, index) => ({ ...stage, amount: pounds(result.amounts[index]!),
    status: result.due[index] ? "due" as const : "planned" as const, frozen: frozenIndexes.has(index) })),
  extrasBeforeSchedule: pounds(result.extrasBeforeSchedule),
  extrasSinceSchedule: pounds(result.extrasSinceSchedule), unscheduledExtras: pounds(result.unscheduledExtras) };
}
