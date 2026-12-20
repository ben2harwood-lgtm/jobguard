import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { profitLines } from "./job-profit-card";
import { MoneyAtRiskList, moneyAtRisk, stagePence, type MoneyAtRiskInput } from "./money-at-risk";
import { money } from "./designed-ui";

vi.stubGlobal("React", React);
const jobId = "00000000-0000-4000-8000-0000000000aa", rev = "00000000-0000-4000-8000-0000000000ab";
const extra = (id: string, pence: number | null, status: "needs_price" | "needs_approval" | "ready_to_invoice" = "ready_to_invoice") =>
  ({ id, description: `extra ${id}`, revisionId: pence === null ? null : rev, revision: pence === null ? null : 1, pence, status,
    href: `/jobs/${jobId}/work#variation-${id}` });
const base: MoneyAtRiskInput = { jobId, today: "2027-01-12", extras: [], work: null, schedule: null, issuedStages: [] };
const stage = (label: string, amount: string, status: "due" | "planned", trigger: { kind: string; date?: string }) => ({ label, amount, status, trigger });

describe("CW-13 money at risk", () => {
  it("shows nothing when nothing is at risk", () => {
    expect(moneyAtRisk(base)).toEqual([]);
    expect(renderToStaticMarkup(<MoneyAtRiskList lines={[]}/>)).toBe("");
  });

  it("before any invoice, shows the job's own approved extras figure, to the penny", () => {
    const lines = moneyAtRisk({ ...base, approvedExtrasPence: 8_500, invoiced: false, extras: [extra("a", 1_99)] });
    expect(lines).toEqual([{ text: "£85.00 of approved extras not on any invoice yet (ex-VAT)", href: `/jobs/${jobId}/work#variations-title` }]);
    expect(lines[0]!.text.startsWith(money(8_500))).toBe(true);
    // A stage invoice, a customer invoice, or stage invoices that can't be read: billing may have started.
    for (const changes of [{ issuedStages: [{ quoteRevisionId: rev, stageIndex: 0 }] }, { invoiced: true }, { issuedStages: null }, { invoiced: null }]) {
      expect(moneyAtRisk({ ...base, approvedExtrasPence: 8_500, invoiced: false, ...changes }).some(line => line.text.includes("approved extras"))).toBe(false);
    }
    expect(moneyAtRisk({ ...base, approvedExtrasPence: 0, invoiced: false })).toEqual([]);
  });

  it("once billing has started, adds up the extras Final Check found that are on no invoice, and links to the first", () => {
    const lines = moneyAtRisk({ ...base, invoiced: true, extras: [extra("a", 8_500), extra("b", 1_99), extra("c", null, "needs_price"), extra("d", 5_000, "needs_approval")] });
    expect(lines).toEqual([{ text: "£86.99 of extras we found, not on any invoice yet (ex-VAT)", href: `/jobs/${jobId}/work#variation-a` }]);
    // The same money() the Money tab uses for its figures.
    expect(lines[0]!.text.startsWith(money(8_699))).toBe(true);
  });

  it("counts the days since the job was finished while the final account is not done", () => {
    const work = { finishedOn: "2027-01-09", locked: false, closed: false };
    expect(moneyAtRisk({ ...base, work })).toEqual([{ text: "Final account not done, 3 days since you finished", href: `/jobs/${jobId}/work#final-account-title` }]);
    expect(moneyAtRisk({ ...base, work: { ...work, finishedOn: "2027-01-11" } })[0]!.text).toBe("Final account not done, 1 day since you finished");
    expect(moneyAtRisk({ ...base, work: { ...work, finishedOn: "2027-01-12" } })[0]!.text).toBe("Final account not done: you finished today");
    expect(moneyAtRisk({ ...base, work: { ...work, locked: true } })).toEqual([]);
    expect(moneyAtRisk({ ...base, work: { ...work, closed: true } })).toEqual([]);
    expect(moneyAtRisk({ ...base, work: { ...work, finishedOn: null } })).toEqual([]);
  });

  it("lists each due stage not invoiced yet, with the schedule's own amount and how late a dated stage is", () => {
    const schedule = { quoteRevisionId: rev, stages: [
      stage("Deposit", "300.00", "due", { kind: "acceptance" }),
      stage("Stage 2", "1200.00", "due", { kind: "date", date: "2027-01-08" }),
      stage("First fix", "450.50", "due", { kind: "task" }),
      stage("Completion", "900.00", "planned", { kind: "date", date: "2027-02-01" }),
    ] };
    const lines = moneyAtRisk({ ...base, schedule, issuedStages: [{ quoteRevisionId: rev, stageIndex: 0 }] });
    expect(lines).toEqual([
      { text: "Stage 2 (£1,200.00 ex-VAT) due 4 days ago, not invoiced yet", href: `/jobs/${jobId}/money#payment-schedule-heading` },
      { text: "First fix (£450.50 ex-VAT) is due, not invoiced yet", href: `/jobs/${jobId}/money#payment-schedule-heading` },
    ]);
    // An invoice for an older quote revision's stage does not count for this schedule.
    expect(moneyAtRisk({ ...base, schedule, issuedStages: [{ quoteRevisionId: "other", stageIndex: 0 }] })[0]!.text)
      .toBe("Deposit (£300.00 ex-VAT) is due, not invoiced yet");
    // When the stage invoices can't be read, no stage line is guessed.
    expect(moneyAtRisk({ ...base, schedule, issuedStages: null })).toEqual([]);
  });

  it("reads stage amounts in whole pence and refuses anything else", () => {
    expect(stagePence("1200.00")).toBe(120_000);
    expect(stagePence("0.07")).toBe(7);
    expect(stagePence("-5.00")).toBeNull();
    expect(stagePence("12.5")).toBeNull();
  });

  it("renders each line as a link, with no fear words", () => {
    const html = renderToStaticMarkup(<MoneyAtRiskList lines={moneyAtRisk({ ...base, invoiced: true, extras: [extra("a", 8_500)],
      work: { finishedOn: "2027-01-09", locked: false, closed: false } })}/>);
    expect(html).toContain(`href="/jobs/${jobId}/work#variation-a"`);
    expect(html).toContain(`href="/jobs/${jobId}/work#final-account-title"`);
    expect(html.replace(/<[^>]*>/gu, " ")).not.toMatch(/warning|danger|risk|lose|losing|urgent|overdue/iu);
  });
});

describe("CW-40d job profit so far on Money", () => {
  const pence = (value: number) => ({ pence: value, currency: "GBP" as const });
  const profit = { version: "v2-job-profit.v1" as const, currency: "GBP" as const, taxBasis: "ex-VAT" as const,
    quoted: pence(500_000), approvedExtras: pence(8_500), jobTotal: pence(508_500), recordedCosts: pence(120_000),
    leftInBudget: pence(388_500), spentPercent: "23.60", notice: "Costs recorded so far only." as const, summary: "" };

  it("says quoted, extras and spent in plain words, and that crew labour is missing until it can be counted", () => {
    expect(profitLines(profit)).toEqual([
      "Quoted £5,000.00, extras £85.00, spent £1,200.00 so far.",
      "£3,885.00 left in the budget.",
      "Your crew's labour isn't counted yet. Give your crew a day rate and put them on dated tasks in the plan.",
      "All figures are before VAT. Spent counts only the costs recorded so far.",
    ]);
  });

  it("shows the crew's labour from the plan, and the crew-days with no day rate", () => {
    const lines = profitLines({ ...profit, expectedLabour: { cost: pence(60_000), crewDays: 4, unratedCrewDays: 1 } });
    expect(lines).toContain("Your crew's labour from the plan: about £600.00 for 3 crew-days. This is an estimate from your day rates.");
    expect(lines).toContain("1 crew-day in the plan has no day rate yet, so it is not counted.");
  });

  it("says over budget, never a minus amount left", () => {
    const lines = profitLines({ ...profit, recordedCosts: pence(558_500), leftInBudget: pence(-50_000) });
    expect(lines).toContain("£500.00 over budget.");
    expect(lines.join(" ")).not.toContain("-");
  });

  it("shows nothing before a price is accepted", () => {
    expect(profitLines({ ...profit, quoted: null, jobTotal: null, leftInBudget: null, spentPercent: null })).toEqual([]);
  });
});
