import { describe, expect, it } from "vitest";
import { initialStageAmounts, paymentScheduleSetV1, paymentStageV1, projectPaymentSchedule, replayPaymentSchedule, type PaymentStage } from "./v2-payment-schedule.js";
const stages: PaymentStage[] = ["30", "40", "30"].map((value, index) => ({ label: `Stage ${index}`, split: { kind: "percentage", value }, trigger: { kind: "acceptance" } }));
const due = (index: number, at = "2026-11-24T12:00:00.000Z") => ({ kind: "due" as const, index, at });
const extra = (pence: number, at = "2026-11-24T13:00:00.000Z") => ({ kind: "extra" as const, variationId: "extra", pence, at });
const now = "2026-11-24T15:00:00.000Z";
describe("K5A payment schedule", () => {
  it("30/40/30 sums exactly including penny remainders and half-even ties", () => {
    expect(initialStageAmounts(10001, stages)).toEqual([3000, 4000, 3001]);
    expect(initialStageAmounts(5, stages)).toEqual([2, 2, 1]);
    expect(initialStageAmounts(3, ["50","50","0"].map(value => ({...stages[0]!,split:{kind:"percentage",value}})))).toEqual([2,1,0]);
    for (let total = 0; total < 1000; total++) expect(initialStageAmounts(total, stages).reduce((a,b) => a+b, 0)).toBe(total);
  });
  it("a fixed deposit leaves an exact remainder", () => {
    expect(initialStageAmounts(10001, [{ ...stages[0]!, split: { kind: "fixed", value: "10.01" } },
      { ...stages[1]!, split: { kind: "percentage", value: "100" } }])).toEqual([1001,9000]);
    expect(() => initialStageAmounts(100, [{ ...stages[0]!, split: { kind: "fixed", value: "2.00" } }, stages[1]!])).toThrow();
  });
  it("honours every entered split: a single stage, mixed splits and over-allocation", () => {
    const pct = (value: string) => ({ ...stages[0]!, split: { kind: "percentage" as const, value } });
    const fix = (value: string) => ({ ...stages[0]!, split: { kind: "fixed" as const, value } });
    // A single stage entered as 10% is refused, never stretched to 100%.
    expect(() => initialStageAmounts(10000, [pct("10")])).toThrow();
    expect(initialStageAmounts(10000, [pct("100")])).toEqual([10000]);
    expect(() => initialStageAmounts(10000, [fix("50.00")])).toThrow();
    expect(initialStageAmounts(10000, [fix("100.00")])).toEqual([10000]);
    // Percentages share what the fixed stages leave, wherever the fixed stage sits.
    expect(initialStageAmounts(10001, [fix("10.01"), pct("50"), pct("50")])).toEqual([1001, 4500, 4500]);
    expect(initialStageAmounts(10001, [pct("50"), fix("10.01"), pct("50")])).toEqual([4500, 1001, 4500]);
    expect(initialStageAmounts(10000, [pct("25"), pct("75"), fix("20.00")])).toEqual([2000, 6000, 2000]);
    // A mixed schedule whose percentages do not make 100% is refused, not capped.
    expect(() => initialStageAmounts(10000, [fix("10.00"), pct("60"), pct("60")])).toThrow();
    expect(() => initialStageAmounts(10000, [fix("10.00"), pct("30"), pct("30")])).toThrow();
    expect(() => initialStageAmounts(10000, [pct("10"), fix("10.00")])).toThrow();
    // Fixed stages over the total are refused.
    expect(() => initialStageAmounts(10000, [fix("60.00"), fix("60.00"), pct("100")])).toThrow();
    expect(() => initialStageAmounts(10000, [fix("60.00"), fix("60.00")])).toThrow();
    for (let total = 0; total < 500; total++) {
      expect(initialStageAmounts(total, [pct("33.33"), fix(total ? "0.01" : "0.00"), pct("66.67")])
        .reduce((a, b) => a + b, 0)).toBe(total);
    }
  });
  it("freezes due amounts and re-splits only planned stages", () => {
    const result = projectPaymentSchedule(10000, stages, [due(0), extra(700)], now);
    expect(result.stages.map(stage => stage.amount)).toEqual(["30.00", "44.00", "33.00"]);
    expect(result.stages.map(stage => stage.status)).toEqual(["due", "planned", "planned"]);
    expect(result.extrasSinceSchedule).toBe("7.00");
  });
  it("all stages due before an extra: no stage changes, extra stays separate", () => {
    const result = projectPaymentSchedule(10000, stages, [extra(700), due(0), due(1), due(2)], now);
    expect(result.stages.map(stage => stage.amount)).toEqual(["30.00", "40.00", "30.00"]);
    expect(result.unscheduledExtras).toBe("7.00");
  });
  it("applies a revised approval once and ignores future facts", () => {
    const result = projectPaymentSchedule(10000, stages, [extra(700), extra(800, "2026-11-24T14:00:00.000Z"),
      due(1, "2026-11-25T00:00:00.000Z")], now);
    expect(result.extrasSinceSchedule).toBe("8.00");
    expect(result.stages.every(stage => stage.status === "planned")).toBe(true);
    expect(result.stages.map(stage => stage.amount)).toEqual(["32.40", "43.20", "32.40"]);
  });
  it("rejects non-exact amounts, unknown fields, invalid percentages and stale-shaped inputs", () => {
    expect(() => initialStageAmounts(100, stages.map(stage => ({ ...stage, split: {kind:"percentage",value:"40"} })))).toThrow();
    expect(paymentScheduleSetV1.safeParse({ version: "payment-schedule-set.v1", stages, expectedVersion: -1 }).success).toBe(false);
  });
});

it.each([true, false])("orders an extra and task within one millisecond (extra first: %s)", extraFirst => {
  const early = "2026-11-24T13:00:00.123100Z", late = "2026-11-24T13:00:00.123900Z";
  const result = projectPaymentSchedule(10000, stages, [due(0), due(2),
    extra(700, extraFirst ? early : late), due(1, extraFirst ? late : early)], now);
  expect(result.stages.map(stage => stage.amount)).toEqual(["30.00", extraFirst ? "47.00" : "40.00", "30.00"]);
  expect(result.unscheduledExtras).toBe(extraFirst ? "0.00" : "7.00");
});
it("keeps extras from before the schedule separate without folding them into stages", () => {
  const result = projectPaymentSchedule(10000, stages, [
    { ...extra(700, "2026-11-24T11:00:00.123100Z"), kind: "prior_extra" },
    { ...extra(800, "2026-11-24T11:00:00.123900Z"), kind: "prior_extra" },
    extra(200),
  ], now);
  expect(result.extrasBeforeSchedule).toBe("8.00");
  expect(result.extrasSinceSchedule).toBe("2.00");
  expect(result.stages.map(stage => stage.amount)).toEqual(["30.60", "40.80", "30.60"]);
});

// V2-K5A-2: frozen due rows decide where an approval goes; created_at only orders approvals no frozen row counts.
describe("K5A-2 frozen due stages", () => {
  const quarters: PaymentStage[] = ["25", "25", "25", "25"].map((value, index) => ({ label: `Stage ${index}`,
    split: { kind: "percentage", value }, trigger: { kind: "acceptance" } }));
  const t = (minute: number) => `2026-11-24T12:${String(minute).padStart(2, "0")}:00.000000Z`;
  const approval = (approvalId: string, pence: number, at: string) =>
    ({ kind: "extra" as const, variationId: approvalId, approvalId, pence, at });
  const sum = (result: ReturnType<typeof projectPaymentSchedule>) => [...result.stages.map(stage => stage.amount),
    result.extrasBeforeSchedule, result.unscheduledExtras].reduce((total, amount) => total + Math.round(Number(amount) * 100), 0);
  const frozen = (index: number, minute: number, counted: string[], amountPence?: number) =>
    ({ index, at: t(minute), countedApprovalIds: counted, amountPence });

  it("BL-04 attributes each penny only to the stage that got it, even when both counted both approvals", () => {
    const split = ["50", "50", "0"].map(value => ({ ...quarters[0]!, split: { kind: "percentage" as const, value } }));
    const rows = split.map((_, index) => frozen(index, 4, ["first", "second"]));
    const result = replayPaymentSchedule(10000, split, [approval("first", 1, t(2)), approval("second", 1, t(3))], t(5), rows);
    expect(result.amounts).toEqual([5001, 5001, 0]);
    expect(result.allocations).toEqual([new Map([["second", 1]]), new Map([["first", 1]]), new Map()]);
  });

  it("BL-04 excludes a zero-value approval even if the remaining stages re-round after a freeze", () => {
    const result = replayPaymentSchedule(10000, quarters, [approval("added", 2, t(1)), approval("free", 0, t(3))],
      t(4), [frozen(0, 2, ["added"], 2500)]);
    expect(result.allocations.some(stage => stage.has("free"))).toBe(false);
  });

  it("BL-04 drops a revised-away share and excludes an addition absorbed by an earlier omission", () => {
    const facts = [approval("added", 400, t(1)), { ...approval("revision", 0, t(2)), variationId: "added" },
      approval("omit", -11000, t(3)), approval("offset", 500, t(4))];
    const result = replayPaymentSchedule(10000, quarters, facts, t(5));
    expect(result.unscheduledExtras).toBe(-500);
    expect(result.allocations).toEqual(quarters.map(() => new Map([["omit", -2500]])));
  });

  it("PS-06: a revision that changes no money moves no pennies between planned stages", () => {
    // Desktop Codex P2 at 45f4d78c: four planned £25 stages get a 2p extra; after stage 0 is due, a description-only
    // revision of that extra re-shared the remaining stages' pennies (25.01/25.00/25.01 for 25.01/25.01/25.00).
    const extra = { kind: "extra" as const, variationId: "v", approvalId: "a1", pence: 2, at: t(1) };
    const before = replayPaymentSchedule(10000, quarters, [extra, due(0, t(2))], t(5));
    const revised = { ...extra, approvalId: "a2", at: t(3) };
    const after = replayPaymentSchedule(10000, quarters, [extra, due(0, t(2)), revised], t(5));
    expect(after.amounts).toEqual(before.amounts);
    expect(after.amounts.reduce((total, pence) => total + pence, 0)).toBe(10002);
    // A real change still moves money, and only by its own amount in total.
    const grown = replayPaymentSchedule(10000, quarters, [extra, due(0, t(2)), { ...revised, pence: 5 }], t(5));
    expect(grown.amounts[0]).toBe(before.amounts[0]);
    expect(grown.amounts.reduce((total, pence) => total + pence, 0)).toBe(10005);
    // An extra that only clears a carried shortfall changes nothing on the planned stages either.
    const omission = { kind: "extra" as const, variationId: "o", approvalId: "o1", pence: -10000, at: t(3) };
    const carried = replayPaymentSchedule(10000, quarters, [extra, due(0, t(2)), omission], t(5));
    const cleared = replayPaymentSchedule(10000, quarters, [extra, due(0, t(2)), omission,
      { kind: "extra" as const, variationId: "p", approvalId: "p1", pence: -carried.unscheduledExtras, at: t(4) }], t(5));
    expect(cleared.amounts).toEqual(carried.amounts);
    expect(cleared.unscheduledExtras).toBe(0);
  });

  it("an omission larger than what is planned is offset by later additions and revisions", () => {
    const halves = quarters.slice(0, 2).map(stage => ({ ...stage, split: { kind: "percentage" as const, value: "50" } }));
    const rows = [frozen(0, 1, [], 5000)];
    const revised = (approvalId: string, pence: number, at: string) =>
      ({ kind: "extra" as const, variationId: "omit", approvalId, pence, at });
    const shown = (facts: ReturnType<typeof approval>[]) => projectPaymentSchedule(10000, halves, facts, t(30), rows);
    // £50 planned, then an £80 omission: the planned stage goes to nothing and only the other -£30 waits unscheduled.
    const omitted = shown([revised("o1", -8000, t(2))]);
    expect([omitted.stages[1]!.amount, omitted.unscheduledExtras]).toEqual(["0.00", "-30.00"]);
    expect(sum(omitted)).toBe(2000);
    // A later £100 addition first offsets the -£80: the planned stage shows the net £70, nothing unscheduled.
    const added = shown([revised("o1", -8000, t(2)), approval("add", 10000, t(3))]);
    expect([added.stages[1]!.amount, added.unscheduledExtras]).toEqual(["70.00", "0.00"]);
    expect(sum(added)).toBe(12000);
    // The omission revised down to £20: the planned stage shows £30.
    const smaller = shown([revised("o1", -8000, t(2)), revised("o2", -2000, t(3))]);
    expect([smaller.stages[1]!.amount, smaller.unscheduledExtras]).toEqual(["30.00", "0.00"]);
    expect(sum(smaller)).toBe(8000);
    // An addition too small to cover it leaves the planned stage at nothing and the remainder unscheduled.
    const partial = shown([revised("o1", -8000, t(2)), approval("add", 1000, t(3))]);
    expect([partial.stages[1]!.amount, partial.unscheduledExtras]).toEqual(["0.00", "-20.00"]);
    expect(sum(partial)).toBe(3000);
    // An addition first, then the omission: the same net either way.
    const reversed = shown([approval("add", 10000, t(2)), revised("o1", -8000, t(3))]);
    expect([reversed.stages[1]!.amount, reversed.unscheduledExtras]).toEqual(["70.00", "0.00"]);
  });

  it("desktop Codex P1: revising an omission that zeroed every planned stage restores the agreed shares", () => {
    const stages = ["20", "40", "40"].map((value, index) => ({ label: `Stage ${index}`,
      split: { kind: "percentage" as const, value }, trigger: { kind: "acceptance" as const } }));
    const rows = [frozen(0, 1, [], 2000)];
    const revised = (approvalId: string, pence: number, at: string) =>
      ({ kind: "extra" as const, variationId: "omit", approvalId, pence, at });
    const shown = (facts: ReturnType<typeof approval>[]) => projectPaymentSchedule(10000, stages, facts, t(30), rows);
    // £20 due, two £40 stages planned; an £80 omission takes both to nothing.
    const omitted = shown([revised("o1", -8000, t(2))]);
    expect(omitted.stages.map(stage => stage.amount)).toEqual(["20.00", "0.00", "0.00"]);
    // Revised to £20: £60 comes back, shared £30 and £30 by the agreed 40/40, not £0 and £60.
    const smaller = shown([revised("o1", -8000, t(2)), revised("o2", -2000, t(3))]);
    expect(smaller.stages.map(stage => stage.amount)).toEqual(["20.00", "30.00", "30.00"]);
    expect([smaller.unscheduledExtras, sum(smaller)]).toEqual(["0.00", 8000]);
    // An addition after the zeroing is shared the same way.
    const added = shown([revised("o1", -8000, t(2)), approval("add", 1000, t(3))]);
    expect(added.stages.map(stage => stage.amount)).toEqual(["20.00", "5.00", "5.00"]);
  });

  it("desktop Codex P1: revising a near-total omission keeps the agreed proportions, not the rounded pennies", () => {
    const halves = ["50", "50"].map((value, index) => ({ label: `Stage ${index}`,
      split: { kind: "percentage" as const, value }, trigger: { kind: "acceptance" as const } }));
    const revised = (approvalId: string, pence: number, at: string) =>
      ({ kind: "extra" as const, variationId: "omit", approvalId, pence, at });
    const shown = (facts: ReturnType<typeof approval>[]) => projectPaymentSchedule(10000, halves, facts, t(30));
    // A £99.99 omission on two £50 stages rounds them to 0p and 1p.
    const omitted = shown([revised("o1", -9999, t(2))]);
    expect(omitted.stages.map(stage => stage.amount)).toEqual(["0.00", "0.01"]);
    // Revised to 1p: £99.98 comes back, split by the agreed 50/50, never £0 and £99.99.
    const smaller = shown([revised("o1", -9999, t(2)), revised("o2", -1, t(3))]);
    expect(smaller.stages.map(stage => stage.amount)).toEqual(["50.00", "49.99"]);
    expect([smaller.unscheduledExtras, sum(smaller)]).toEqual(["0.00", 9999]);
  });

  it("desktop Codex P2: an agreed 0% stage never receives a rounding penny", () => {
    const split = ["25", "25", "25", "25", "0"].map((value, index) => ({ label: `Stage ${index}`,
      split: { kind: "percentage" as const, value }, trigger: { kind: "acceptance" as const } }));
    const start = initialStageAmounts(10002, split);
    expect(start.at(-1)).toBe(0);
    expect(start.reduce((a, b) => a + b, 0)).toBe(10002);
    // A later extra shared across the planned stages leaves the 0% stage at nothing too.
    const shown = projectPaymentSchedule(10002, split, [approval("add", 3, t(2))], t(30));
    expect(shown.stages.at(-1)!.amount).toBe("0.00");
    expect(sum(shown)).toBe(10005);
  });

  it("desktop Codex P1: an extra after a 100% deposit is unscheduled, never put on a 0% completion stage", () => {
    const split: PaymentStage[] = [
      { label: "Deposit", split: { kind: "percentage", value: "100" }, trigger: { kind: "acceptance" } },
      { label: "Completion", split: { kind: "percentage", value: "0" }, trigger: { kind: "date", date: "2099-01-01" } }];
    const rows = [frozen(0, 1, [], 10000)];
    const shown = projectPaymentSchedule(10000, split, [approval("add", 2000, t(2))], t(30), rows);
    expect(shown.stages.map(stage => stage.amount)).toEqual(["100.00", "0.00"]);
    expect(shown.unscheduledExtras).toBe("20.00");
    expect(sum(shown)).toBe(12000);
  });

  it("desktop Codex P1: a year-zero date is refused before it is saved", () => {
    const stage = (date: string) => ({ label: "Final", split: { kind: "percentage", value: "100" }, trigger: { kind: "date", date } });
    expect(paymentStageV1.safeParse(stage("0000-01-01")).success).toBe(false);
    expect(paymentStageV1.safeParse(stage("2027-01-01")).success).toBe(true);
  });

  it("an approval in row k's set but not row k-1's lands between due facts k-1 and k (three frozen rows)", () => {
    // "a" started before stage 1 froze but committed after it; stage 2's freeze counted it.
    const facts = [approval("a", 700, t(4)), approval("b", 300, t(5))];
    const rows = [frozen(0, 1, []), frozen(1, 5, []), frozen(2, 9, ["a"])];
    const pending = replayPaymentSchedule(10000, quarters, facts.slice(0, 1), t(9), rows);
    expect(pending.amounts).toEqual([2500, 2500, 2850, 2850]);
    const stored = rows.map((row, index) => ({ ...row, amountPence: pending.amounts[index] }));
    const result = projectPaymentSchedule(10000, quarters, facts, t(30), stored);
    // b is counted by no frozen row, so it goes after every frozen due fact, although its created_at is earlier.
    expect(result.stages.map(stage => stage.amount)).toEqual(["25.00", "25.00", "28.50", "31.50"]);
    expect(result.stages.map(stage => stage.frozen)).toEqual([true, true, true, false]);
    expect(sum(result)).toBe(10000 + 700 + 300);
    // Ordered only by created_at, a would have changed stage 1, which the builder had already been shown as due.
    expect(projectPaymentSchedule(10000, quarters, [...facts, ...[0, 1, 2].map(index => ({ kind: "due" as const, index,
      at: t([1, 5, 9][index]!) }))], t(30)).stages[1]!.amount).not.toBe("25.00");
  });

  it("the race: B's frozen stage keeps its amount, A goes to the next stage, then to the final account", () => {
    const facts = [approval("a", 700, t(4))];
    const twoStages = quarters.slice(0, 2).map(stage => ({ ...stage, split: { kind: "percentage" as const, value: "50" } }));
    const next = projectPaymentSchedule(10000, twoStages, facts, t(30), [frozen(0, 5, [], 5000)]);
    expect(next.stages.map(stage => stage.amount)).toEqual(["50.00", "57.00"]);
    expect(sum(next)).toBe(10700);
    const last = projectPaymentSchedule(10000, twoStages, facts, t(30), [frozen(0, 1, [], 5000), frozen(1, 5, [], 5000)]);
    expect(last.stages.map(stage => stage.amount)).toEqual(["50.00", "50.00"]);
    expect(last.unscheduledExtras).toBe("7.00");
    expect(sum(last)).toBe(10700);
  });

  it("a frozen stage shows its stored amount exactly and the job total still adds up", () => {
    const result = projectPaymentSchedule(10000, quarters, [approval("a", 700, t(2))], t(30), [frozen(0, 5, ["a"], 2600)]);
    expect(result.stages[0]!.amount).toBe("26.00");
    expect(sum(result)).toBe(10700);
  });

  it("D3 midnight: unstored, a late-committing 23:59:59 approval would move a due date stage; the stored freeze keeps it", () => {
    const halves = quarters.slice(0, 2).map((stage, index) => ({ ...stage, split: { kind: "percentage" as const, value: "50" },
      trigger: index ? { kind: "date" as const, date: "2026-11-27" } : stage.trigger }));
    const midnight = { kind: "due" as const, index: 1, at: "2026-11-27T00:00:00.000000Z" };
    const accepted = [frozen(0, 1, [], 5000)];
    const late = approval("a", 700, "2026-11-26T23:59:59.000000Z");
    // Read at 00:00:01 while the approval transaction is still open: it is not visible yet.
    const open = projectPaymentSchedule(10000, halves, [midnight], "2026-11-27T00:00:01.000000Z", accepted);
    expect(open.stages.map(stage => [stage.amount, stage.status])).toEqual([["50.00", "due"], ["50.00", "due"]]);
    expect(open.unscheduledExtras).toBe("0.00");
    // After commit its created_at is before midnight, so the date stage's shown amount changes.
    const committed = projectPaymentSchedule(10000, halves, [midnight, late], "2026-11-27T00:00:02.000000Z", accepted);
    expect(committed.stages.map(stage => stage.amount)).toEqual(["50.00", "57.00"]);
    expect(committed.stages[1]!.frozen).toBe(false);
    expect(sum(committed)).toBe(10700);
    // The repository stores the freeze the first time a read finds the stage due (00:00:01, approval not counted).
    // After that the same late commit cannot move the due amount: it goes after the stage, on the final account.
    const stored = [...accepted, { index: 1, at: midnight.at, countedApprovalIds: [], amountPence: 5000 }];
    const kept = projectPaymentSchedule(10000, halves, [midnight, late], "2026-11-27T00:00:02.000000Z", stored);
    expect(kept.stages.map(stage => [stage.amount, stage.frozen])).toEqual([["50.00", true], ["50.00", true]]);
    expect(kept.unscheduledExtras).toBe("7.00");
    expect(sum(kept)).toBe(10700);
  });
});

// V2-K5A-1: origin is not a replay input; extras from builder_logged, final_review and jobguard_catch all count.
describe("K5A-1 every approved extra counts", () => {
  it("replays a fact set built from three origins to the full total, a later revision replacing the earlier one", () => {
    const facts = [due(0),
      { kind: "extra" as const, variationId: "builder_logged", pence: 700, at: "2026-11-24T13:00:00.000Z" },
      { kind: "extra" as const, variationId: "final_review", pence: 800, at: "2026-11-24T13:01:00.000Z" },
      { kind: "extra" as const, variationId: "jobguard_catch", pence: 900, at: "2026-11-24T13:02:00.000Z" },
      { kind: "extra" as const, variationId: "jobguard_catch", pence: 1500, at: "2026-11-24T13:03:00.000Z" }];
    const result = replayPaymentSchedule(10000, stages, facts, now);
    expect(result.extrasSinceSchedule).toBe(3000);
    expect(result.amounts[0]).toBe(3000);
    expect(result.amounts.reduce((a, b) => a + b, 0) + result.unscheduledExtras).toBe(13000);
  });
});
