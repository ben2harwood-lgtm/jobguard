import { describe, expect, it } from "vitest";
import { initialStageAmounts, paymentScheduleSetV1, projectPaymentSchedule, replayPaymentSchedule, type PaymentStage } from "./v2-payment-schedule.js";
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

  it("D3 midnight: an approval created 23:59:59 before a date stage changes that stage once it commits (known gap, K5B freezes)", () => {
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

describe("K5 train review repairs", () => {
  const split = (kind: "fixed" | "percentage", value: string): PaymentStage => ({ ...stages[0]!, split: { kind, value } });
  it("an overallocated split is refused before rounding, never saved with clipped amounts", () => {
    expect(() => initialStageAmounts(10000, [split("fixed", "80.00"), split("percentage", "50"), split("percentage", "0")]))
      .toThrow("SCHEDULE_INVALID");
    // Exactly full is still allowed, and a penny of half-even rounding is still absorbed by the remainder.
    expect(initialStageAmounts(10000, [split("fixed", "80.00"), split("percentage", "20"), split("percentage", "0")])).toEqual([8000, 2000, 0]);
    expect(initialStageAmounts(3, [split("percentage", "50"), split("percentage", "50"), split("percentage", "0")])).toEqual([2, 1, 0]);
  });
  it("an exactly funded mixed split saves: rounding pennies come from the percentage stages, not a later fixed amount", () => {
    // £100.10 as 15%, 15%, £70.07 and the rest: both 15% stages round to £15.02, which would leave £70.06.
    expect(initialStageAmounts(10010, [split("percentage", "15"), split("percentage", "15"), split("fixed", "70.07"),
      split("percentage", "0")])).toEqual([1502, 1501, 7007, 0]);
  });
  it("revising an omission reverses its earlier allocation first: £20 off, then £5 off, leaves £5 to draft", () => {
    const two = [split("fixed", "90.00"), split("percentage", "100")];
    const omission = (pence: number, at: string) => ({ kind: "extra" as const, variationId: "omission", pence, at });
    const first = replayPaymentSchedule(10000, two, [due(0), omission(-2000, "2026-11-24T13:00:00.000Z")], now);
    expect(first.amounts).toEqual([9000, 1000]);
    expect(first.unscheduledExtras).toBe(-2000);
    const revised = replayPaymentSchedule(10000, two, [due(0), omission(-2000, "2026-11-24T13:00:00.000Z"),
      omission(-500, "2026-11-24T14:00:00.000Z")], now);
    expect(revised.amounts).toEqual([9000, 500]);
    expect(revised.unscheduledExtras).toBe(0);
    expect(revised.extrasSinceSchedule).toBe(-500);
    expect(revised.amounts.reduce((a, b) => a + b, 0) + revised.unscheduledExtras).toBe(9500);
  });
  it("revising an omission up past the stages left lands where the same omission approved directly would (desktop Codex P1 on 844748a1)", () => {
    const two = [split("fixed", "90.00"), split("percentage", "100")];
    const omission = (pence: number, at: string) => ({ kind: "extra" as const, variationId: "omission", pence, at });
    const first = replayPaymentSchedule(10000, two, [due(0), omission(-500, "2026-11-24T13:00:00.000Z")], now);
    expect(first.amounts).toEqual([9000, 500]);
    const revised = replayPaymentSchedule(10000, two, [due(0), omission(-500, "2026-11-24T13:00:00.000Z"),
      omission(-2000, "2026-11-24T14:00:00.000Z")], now);
    const direct = replayPaymentSchedule(10000, two, [due(0), omission(-2000, "2026-11-24T14:00:00.000Z")], now);
    expect(revised.amounts).toEqual([9000, 1000]);
    expect(revised.unscheduledExtras).toBe(-2000);
    expect([revised.amounts, revised.unscheduledExtras]).toEqual([direct.amounts, direct.unscheduledExtras]);
    // And back down again: the £5 it ends at is drafted from the open stage, with nothing left outside.
    const back = replayPaymentSchedule(10000, two, [due(0), omission(-500, "2026-11-24T13:00:00.000Z"),
      omission(-2000, "2026-11-24T14:00:00.000Z"), omission(-500, "2026-11-24T15:00:00.000Z")], now);
    expect([back.amounts, back.unscheduledExtras]).toEqual([[9000, 500], 0]);
  });
  it("revising an extra after a stage froze keeps the frozen share and drafts only the rest (desktop Codex P1 on 86329aa0)", () => {
    // £1,000 as 90/10. A £200 extra makes £1,080 and £120; stage 0 freezes at £1,080; the extra is revised to £210.
    const split90 = [split("percentage", "90"), split("percentage", "10")];
    const change = (pence: number, at: string) => ({ kind: "extra" as const, variationId: "extra", pence, at });
    const freeze = { index: 0, at: "2026-11-24T13:30:00.000Z", countedApprovalIds: ["a200"], amountPence: 108000 };
    const approved = { ...change(20000, "2026-11-24T13:00:00.000Z"), approvalId: "a200" };
    const first = replayPaymentSchedule(100000, split90, [approved], now);
    expect(first.amounts).toEqual([108000, 12000]);
    const revised = replayPaymentSchedule(100000, split90, [approved, change(21000, "2026-11-24T14:00:00.000Z")], now, [freeze]);
    expect(revised.amounts).toEqual([108000, 13000]);
    expect(revised.unscheduledExtras).toBe(0);
    expect(revised.extrasSinceSchedule).toBe(21000);
    expect(revised.amounts.reduce((a, b) => a + b, 0) + revised.unscheduledExtras).toBe(121000);
    // Down below the frozen share: stage 1 can't go under nothing, so the rest waits outside the stages.
    const down = replayPaymentSchedule(100000, split90, [approved, change(5000, "2026-11-24T14:00:00.000Z")], now, [freeze]);
    expect([down.amounts, down.unscheduledExtras]).toEqual([[108000, 10000], -13000]);
  });
  it("revising an extra after another variation used the open balance changes only by the difference (desktop Codex P1 on 06b20d92)", () => {
    // £1,000 as £900 (due) and £100. A £200 extra makes the open stage £300; a £250 omission takes it to £50; the extra
    // is then revised to £210: £60 to draft and nothing outside, not £260 and -£200.
    const two = [split("fixed", "900.00"), split("percentage", "100")];
    const change = (id: string, pence: number, at: string) => ({ kind: "extra" as const, variationId: id, pence, at });
    const facts = [due(0), change("extra", 20000, "2026-11-24T13:00:00.000Z"), change("omission", -25000, "2026-11-24T13:30:00.000Z")];
    expect(replayPaymentSchedule(100000, two, facts, now).amounts).toEqual([90000, 5000]);
    const revised = replayPaymentSchedule(100000, two, [...facts, change("extra", 21000, "2026-11-24T14:00:00.000Z")], now);
    expect([revised.amounts, revised.unscheduledExtras]).toEqual([[90000, 6000], 0]);
    expect(revised.extrasSinceSchedule).toBe(-4000);
  });
  it("a revision whose earlier share can't come off the stages leaves them as they are (desktop Codex P1 on 3ff23923)", () => {
    // £900 due and £100 open. A £200 extra and a £250 omission leave £50 open. The extra is revised down to £100, then
    // revised again at the same £100 with only its description changed. The open stage stays £50 through both, with
    // -£100 outside, and a freeze takes that £50, not £250.
    const two = [split("fixed", "900.00"), split("percentage", "100")];
    const change = (id: string, pence: number, at: string) => ({ kind: "extra" as const, variationId: id, pence, at });
    const facts = [due(0), change("extra", 20000, "2026-11-24T13:00:00.000Z"), change("omission", -25000, "2026-11-24T13:30:00.000Z"),
      change("extra", 10000, "2026-11-24T14:00:00.000Z")];
    const down = replayPaymentSchedule(100000, two, facts, now);
    expect([down.amounts, down.unscheduledExtras]).toEqual([[90000, 5000], -10000]);
    const same = [...facts, change("extra", 10000, "2026-11-24T14:30:00.000Z")];
    const neutral = replayPaymentSchedule(100000, two, same, now);
    expect([neutral.amounts, neutral.unscheduledExtras]).toEqual([[90000, 5000], -10000]);
    const drafted = replayPaymentSchedule(100000, two, same, now,
      [{ index: 1, at: "2026-11-24T15:00:00.000Z", countedApprovalIds: [], amountPence: neutral.amounts[1]! }]);
    expect([drafted.amounts, drafted.unscheduledExtras, drafted.due]).toEqual([[90000, 5000], -10000, [true, true]]);
    expect(drafted.amounts.reduce((a, b) => a + b, 0) + drafted.unscheduledExtras).toBe(85000);
  });
  it("re-approving a variation at the same amount leaves it where it sits (desktop Codex P1 on 89fd2f32)", () => {
    // £900 due and £100 open. A £200 omission can't fit and waits outside; a £300 extra makes the open stage £400. The
    // omission is re-approved at £200 with a new description: the stage stays £400 and freezes there, with -£200 outside.
    const two = [split("fixed", "900.00"), split("percentage", "100")];
    const change = (id: string, pence: number, at: string) => ({ kind: "extra" as const, variationId: id, pence, at });
    const facts = [due(0), change("omission", -20000, "2026-11-24T13:00:00.000Z"), change("extra", 30000, "2026-11-24T13:30:00.000Z"),
      change("omission", -20000, "2026-11-24T14:00:00.000Z")];
    const same = replayPaymentSchedule(100000, two, facts, now);
    expect([same.amounts, same.unscheduledExtras]).toEqual([[90000, 40000], -20000]);
    const drafted = replayPaymentSchedule(100000, two, facts, now,
      [{ index: 1, at: "2026-11-24T15:00:00.000Z", countedApprovalIds: [], amountPence: same.amounts[1]! }]);
    expect([drafted.amounts, drafted.unscheduledExtras]).toEqual([[90000, 40000], -20000]);
  });
  it("a corrected omission is shared by the planned split, not by the rounded balances the first one left (desktop Codex P1 on 107aebfd)", () => {
    const halves = [{ label: "First half", split: { kind: "percentage" as const, value: "50" }, trigger: { kind: "acceptance" as const } },
      { label: "Second half", split: { kind: "percentage" as const, value: "50" }, trigger: { kind: "date" as const, date: "2099-01-01" } }];
    const omission = (pence: number, at: string) => ({ kind: "extra" as const, variationId: "omission", pence, at });
    const first = replayPaymentSchedule(100000, halves, [omission(-99999, "2026-11-24T13:00:00.000Z")], now);
    expect(first.amounts).toEqual([0, 1]);
    const corrected = replayPaymentSchedule(100000, halves, [omission(-99999, "2026-11-24T13:00:00.000Z"),
      omission(-10000, "2026-11-24T14:00:00.000Z")], now);
    const direct = replayPaymentSchedule(100000, halves, [omission(-10000, "2026-11-24T14:00:00.000Z")], now);
    expect(corrected.amounts).toEqual([45000, 45000]);
    expect(corrected.amounts).toEqual(direct.amounts);
    // The projection a draft freezes from shows the same stage amounts.
    expect(projectPaymentSchedule(100000, halves, [omission(-99999, "2026-11-24T13:00:00.000Z"),
      omission(-10000, "2026-11-24T14:00:00.000Z")], now).stages.map(stage => stage.amount)).toEqual(["450.00", "450.00"]);
  });

  it("a revision of an extra that was shared across the stages still applies only its difference", () => {
    const result = replayPaymentSchedule(10000, stages, [extra(700), extra(800, "2026-11-24T14:00:00.000Z")], now);
    expect(result.amounts.reduce((a, b) => a + b, 0)).toBe(10800);
    expect(result.unscheduledExtras).toBe(0);
  });
});
