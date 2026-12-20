import React from "react";
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DateStageLine, formForRevision, stageDate, stageDateTooFar, V2PaymentSchedule } from "./v2-payment-schedule";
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
  expect(html).toContain("due from 1 Feb 2027; amount fixed once it is due");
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

// CW-06: plain-word stage dates, and no stage date more than three years ahead.
it("shows a stage date in plain words and says Date not set only when there is none", () => {
  expect(stageDate("2027-02-01")).toBe("1 Feb 2027");
  expect(stageDate("2099-01-01")).toBe("1 Jan 2099");
  expect(stageDate("")).toBe("Date not set");
  expect(stageDate("not a date")).toBe("Date not set");
});
it("refuses a stage date more than three years ahead", () => {
  const today = new Date("2026-12-18T10:00:00Z");
  expect(stageDateTooFar("2029-12-18", today)).toBe(false);
  expect(stageDateTooFar("2029-12-19", today)).toBe(true);
  expect(stageDateTooFar("2099-01-01", today)).toBe(true);
  expect(stageDateTooFar("2027-06-01", today)).toBe(false);
});
