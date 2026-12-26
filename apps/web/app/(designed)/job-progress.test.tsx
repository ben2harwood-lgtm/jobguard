import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { JobProgressBar, JobProgressView, jobProgress } from "./job-progress";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const render = (...args: Parameters<typeof jobProgress>) => renderToStaticMarkup(<JobProgressBar jobId="11111111-1111-4111-8111-111111111111" status={args[0]} delivery={args[1]}/>);
const states = (html: string) => [...html.matchAll(/<li class="(done|current|todo)"/gu)].map(match => match[1]);

describe("CW-10 job progress on the job header", () => {
  beforeAll(() => { vi.stubGlobal("React", React); });
  it("draft: the quote is under way, never an empty bar", () => {
    const html = render("draft");
    expect(states(html)).toEqual(["current", "todo", "todo", "todo", "todo"]);
    expect(html).toContain("--job-progress-fill:15%");
    expect(html).toContain("Next:</strong> finish the quote");
  });
  it("quoting, not sent yet: send the quote", () => {
    for (const delivery of [undefined, "not_sent", "queued", "outcome_unknown", "unknown"] as const)
      expect(jobProgress("quoting", delivery)).toEqual({ done: 0, next: "send the quote" });
    expect(states(render("quoting", "not_sent"))).toEqual(["current", "todo", "todo", "todo", "todo"]);
  });
  it("quoting and sent: the quote is done and the customer's yes is under way", () => {
    const html = render("quoting", "delivered");
    expect(states(html)).toEqual(["done", "current", "todo", "todo", "todo"]);
    expect(html).toContain("Next:</strong> the customer says yes to the quote");
  });
  it("accepted: plan the work", () => {
    const html = render("accepted");
    expect(states(html)).toEqual(["done", "done", "current", "todo", "todo"]);
    expect(html).toContain("Next:</strong> plan the work");
    expect(html).toContain('aria-current="step"');
  });
  it("live: the work is under way, then the final account", () => {
    const html = render("live");
    expect(states(html)).toEqual(["done", "done", "current", "todo", "todo"]);
    expect(html).toContain("Next:</strong> finish the work, then build the final account");
  });
  it("invoiced: the final account is done and payment is next", () => {
    const html = render("invoiced");
    expect(states(html)).toEqual(["done", "done", "done", "done", "current"]);
    expect(html).toContain("--job-progress-fill:95%");
    expect(html).toContain("Next:</strong> record the customer’s payment");
  });
  it("paid: every step is filled and nothing is next", () => {
    const html = render("paid");
    expect(states(html)).toEqual(["done", "done", "done", "done", "done"]);
    expect(html).toContain("--job-progress-fill:100%");
    expect(html).toContain("Paid in full. Every step is done.");
    expect(html).not.toContain("Next:");
  });
  it("lost: no bar, a plain line instead", () => {
    const html = render("lost");
    expect(html).not.toContain("<ol");
    expect(html).toContain("This job did not go ahead.");
  });
  it("names the steps in plain words, with no count of steps left", () => {
    const html = render("live");
    for (const label of ["Quote", "Agreed", "Work", "Final account", "Paid"]) expect(html).toContain(`<small>${label}`);
    expect(html).not.toMatch(/\d+\s+of\s+\d+/u);
  });
});

it("a live job moves to the final account once the work is finished on site or the final account is locked", () => {
  expect(jobProgress("live", undefined, null)).toEqual({ done: 2, next: "finish the work, then build the final account" });
  expect(jobProgress("live", undefined, { finished: false, locked: false, closed: false })?.done).toBe(2);
  expect(jobProgress("live", undefined, { finished: true, locked: false, closed: false })).toEqual({ done: 3, next: "build the final account" });
  expect(jobProgress("live", undefined, { finished: true, locked: true, closed: false })).toEqual({ done: 3, next: "run the Final Check, then issue the invoice" });
  // The site-work state only matters while the job is live.
  expect(jobProgress("invoiced", undefined, { finished: true, locked: true, closed: false })?.done).toBe(4);
});

// Close-area walk 23 Dec (pilot): after the final invoice was issued the job stayed live (main never moves a live job
// on when an invoice is issued), so the header still said to issue the invoice. The header now reads the saved
// invoices, as the Next step button already does.
it("a live job whose final invoice is issued says to record the payment, and paid fills every step", () => {
  const locked = { finished: true, locked: true, closed: false };
  const pay = (state: string) => ({ state, label: "", paymentStatus: "", invoiceCount: 1 }) as never;
  expect(jobProgress("live", undefined, locked, pay("unpaid"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("part_paid"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("outstanding"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("paid"))).toEqual({ done: 5, next: "" });
  // Settled without a known cash payment (payment source unavailable, credited, zero): every step is done, but it doesn't say paid.
  expect(jobProgress("live", undefined, locked, pay("settled"))).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  expect(jobProgress("live", undefined, locked, pay("credited"))).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  expect(jobProgress("live", undefined, locked, pay("zero_balance"))).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  // No invoice yet, or the invoices can't be read: the work-state step stays.
  expect(jobProgress("live", undefined, locked, pay("not_invoiced"))).toEqual({ done: 3, next: "run the Final Check, then issue the invoice" });
  expect(jobProgress("live", undefined, locked, null)).toEqual({ done: 3, next: "run the Final Check, then issue the invoice" });
  expect(renderToStaticMarkup(<JobProgressView progress={jobProgress("live", undefined, locked, pay("credited"))}/>)).toContain("Nothing is owed on the invoice. Every step is done.");
});
