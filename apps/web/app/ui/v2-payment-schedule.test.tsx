import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DateStageLine, defaultsOutcome, formForRevision, startingStages, V2PaymentSchedule } from "./v2-payment-schedule";
it("shows a loading state and the net practice boundary without invoice actions", () => {
  const html = renderToStaticMarkup(<V2PaymentSchedule jobId="11111111-1111-4111-8111-111111111111"/>);
  expect(html).toContain("Payment schedule");
  expect(html).toContain("Every amount here is ex-VAT");
  expect(html).toContain("No invoice is issued or sent");
  expect(html).toContain("nothing is sent or charged");
  expect(html).toContain("Loading payment schedule");
  expect(html).not.toContain("Send invoice");
});
it("says a date stage's amount is fixed once it is due, not when it is invoiced", () => {
  const html = renderToStaticMarkup(<DateStageLine label="Second fix" amount="400.00" date="2027-02-01"/>);
  expect(html).toContain("due from 2027-02-01; amount fixed once it is due");
  expect(html).not.toContain("when invoiced");
});
it("clears the typed stages when a poll shows another accepted quote, and keeps them otherwise", () => {
  const typed = [{ label: "Deposit", kind: "percentage" as const, value: "50", trigger: "acceptance" as const, date: "", task: "" }];
  expect(formForRevision(null, "rev-a", typed)).toEqual({ changed: false, stages: typed });
  expect(formForRevision("rev-a", "rev-a", typed)).toEqual({ changed: false, stages: typed });
  const moved = formForRevision("rev-a", "rev-b", typed);
  expect(moved.changed).toBe(true);
  expect(moved.stages.map(stage => stage.value)).toEqual(["30", "40", "30"]);
});

it("Q147: a new schedule starts from the firm's default deposit, the rest on completion, and still totals 100%", () => {
  const split = (stages: ReturnType<typeof startingStages>) => stages.map(stage => [stage.label, stage.value, stage.trigger]);
  expect(split(startingStages(null))).toEqual([["Deposit", "30", "acceptance"], ["Stage", "40", "date"], ["Completion", "30", "date"]]);
  expect(split(startingStages(2500))).toEqual([["Deposit", "25", "acceptance"], ["Completion", "75", "date"]]);
  expect(split(startingStages(1250))).toEqual([["Deposit", "12.5", "acceptance"], ["Completion", "87.5", "date"]]);
  expect(split(startingStages(1))).toEqual([["Deposit", "0.01", "acceptance"], ["Completion", "99.99", "date"]]);
  expect(split(startingStages(10000))).toEqual([["Deposit", "100", "acceptance"]]);
  // A cleared form (another accepted quote) starts from the same stages.
  expect(formForRevision("rev-a", "rev-b", [], startingStages(2500)).stages).toEqual(startingStages(2500));
});

it("Codex #1376: a failed defaults lookup is told apart from no defaults, so a 30% deposit is never silently substituted", () => {
  expect(defaultsOutcome(200, { defaults: { depositBasisPoints: 2500 } })).toEqual({ depositBasisPoints: 2500 });
  expect(defaultsOutcome(200, { defaults: null })).toEqual({ depositBasisPoints: null });
  expect(defaultsOutcome(200, { defaults: { depositBasisPoints: null } })).toEqual({ depositBasisPoints: null });
  for (const status of [401, 403, 404]) expect(defaultsOutcome(status, { code: "FORBIDDEN" })).toEqual({ depositBasisPoints: null });
  expect(defaultsOutcome(503, { code: "FIRM_DEFAULT_UNAVAILABLE" })).toBe("failed");
  expect(defaultsOutcome(500, null)).toBe("failed");
  expect(defaultsOutcome(200, {})).toBe("failed");
});
