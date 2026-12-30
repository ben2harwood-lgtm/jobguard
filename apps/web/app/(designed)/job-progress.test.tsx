import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EXTRAS_OUTSTANDING_NEXT, EXTRAS_UNKNOWN_NEXT, JobProgressBar, JobProgressView, extrasAfterFinal, jobProgress } from "./job-progress";
import { deriveJobPaymentState, jobPaymentFacts } from "../lib/invoice-payment-state";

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
it("a live job whose final invoice is issued says to record the payment, and paid fills every step once the extras are clear", () => {
  const locked = { finished: true, locked: true, closed: false };
  const pay = (state: string) => ({ state, label: "", paymentStatus: "", invoiceCount: 1 }) as never;
  expect(jobProgress("live", undefined, locked, pay("unpaid"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("part_paid"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("outstanding"))).toEqual({ done: 4, next: "record the customer’s payment" });
  expect(jobProgress("live", undefined, locked, pay("paid"), "clear")).toEqual({ done: 5, next: "" });
  // Settled without a known cash payment (payment source unavailable, credited, zero): every step is done, but it doesn't say paid.
  expect(jobProgress("live", undefined, locked, pay("settled"), "clear")).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  expect(jobProgress("live", undefined, locked, pay("credited"), "clear")).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  expect(jobProgress("live", undefined, locked, pay("zero_balance"), "clear")).toEqual({ done: 5, next: "", finished: "Nothing is owed on the invoice. Every step is done." });
  // No invoice yet, or the invoices can't be read: the work-state step stays.
  expect(jobProgress("live", undefined, locked, pay("not_invoiced"))).toEqual({ done: 3, next: "run the Final Check, then issue the invoice" });
  expect(jobProgress("live", undefined, locked, null)).toEqual({ done: 3, next: "run the Final Check, then issue the invoice" });
  expect(renderToStaticMarkup(<JobProgressView progress={jobProgress("live", undefined, locked, pay("credited"), "clear")}/>)).toContain("Nothing is owed on the invoice. Every step is done.");
});

// Outside review A8.5 (26 Dec): only extras confirmed clear may say every step is done.
it("a paid final invoice with extras owed, or extras not yet read or unreadable, never says every step is done", () => {
  const locked = { finished: true, locked: true, closed: false };
  const pay = (state: string) => ({ state, label: "", paymentStatus: "", invoiceCount: 1 }) as never;
  for (const state of ["paid", "settled", "credited", "zero_balance"]) {
    expect(jobProgress("live", undefined, locked, pay(state), "outstanding")).toEqual({ done: 4, next: EXTRAS_OUTSTANDING_NEXT });
    expect(jobProgress("live", undefined, locked, pay(state), "unknown")).toEqual({ done: 4, next: EXTRAS_UNKNOWN_NEXT });
    expect(jobProgress("live", undefined, locked, pay(state))).toEqual({ done: 4, next: EXTRAS_UNKNOWN_NEXT });
  }
  const html = renderToStaticMarkup(<JobProgressView progress={jobProgress("live", undefined, locked, pay("paid"), "outstanding")}/>);
  expect(html).not.toContain("Every step is done");
  expect(html).toContain("sort out the extras that aren’t on the invoice");
});

// Outside review A8.8 (26 Dec): a paid deposit or stage invoice alone is not a final invoice.
it("a paid deposit with the work still under way stays on the work step", () => {
  const deposit = { id: "22222222-2222-4222-8222-222222222222", totalPence: 50000, balancePence: 0, customerCreditPence: 0, paidPence: 50000, creditedPence: 0 };
  const payment = deriveJobPaymentState(jobPaymentFacts({ invoices: [], stageInvoices: [deposit] }));
  expect(payment.state).toBe("not_invoiced");
  expect(jobProgress("live", undefined, { finished: false, locked: false, closed: false }, payment, "clear")).toEqual({ done: 2, next: "finish the work, then build the final account" });
  // Even a state other than not_invoiced with no invoices counted is never read as a final invoice.
  expect(jobProgress("live", undefined, { finished: false, locked: false, closed: false }, { ...payment, state: "paid" }, "clear")?.done).toBe(2);
});

it("reads the extras with the Money screen's own check: anything left off, changed or undecided is outstanding, an unreadable change is unknown", () => {
  const scope = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const line = (n: number, netPence: number, kind = "variation") => ({ scopeItemId: scope(n), description: `Line ${n}`, netPence, kind });
  const view = (lines: unknown[], snapshot: unknown, extra: Record<string, unknown> = {}) => ({ captures: [], account: { id: scope(9), lines, pending: [] },
    lock: { finalAccountRevisionId: scope(8), snapshot }, ...extra }) as never;
  const clear = { undecided: 0, pending: [], drafts: [], outside: [] };
  expect(extrasAfterFinal(null, clear)).toBe("unknown");
  expect(extrasAfterFinal({ captures: [], account: null, lock: null } as never, clear)).toBe("unknown");
  // Locked account is still the current one, nothing pending: clear.
  expect(extrasAfterFinal({ captures: [], account: { id: scope(8), lines: [line(1, 100, "baseline")], pending: [] }, lock: { finalAccountRevisionId: scope(8) } } as never, clear)).toBe("clear");
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)], { lines: [{ scopeItemId: scope(1), netPence: 100 }] }), clear)).toBe("outstanding");
  expect(extrasAfterFinal(view([line(1, 200, "baseline")], { lines: [{ scopeItemId: scope(1), netPence: 100 }] }), clear)).toBe("outstanding");
  expect(extrasAfterFinal(view([line(1, 100, "baseline")], "unreadable"), clear)).toBe("unknown");
  const locked = { captures: [], account: { id: scope(8), lines: [], pending: [] }, lock: { finalAccountRevisionId: scope(8) } } as never;
  expect(extrasAfterFinal(locked, null)).toBe("unknown");
  expect(extrasAfterFinal(locked, { ...clear, drafts: ["Manual tap"] })).toBe("outstanding");
  expect(extrasAfterFinal(locked, { ...clear, undecided: 1 })).toBe("outstanding");
  expect(extrasAfterFinal(locked, { ...clear, pending: [{ description: "Tap", pence: 4500 }] })).toBe("outstanding");
  expect(extrasAfterFinal(locked, { ...clear, outside: ["Socket"] })).toBe("outstanding");
});

// SUPP-INV: once an extras invoice is issued for the current final account, the extras on it are billed.
it("extras billed on their own invoice for the current account are clear; anything newer, waiting or changed still isn't", () => {
  const scope = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const line = (n: number, netPence: number, kind = "variation") => ({ scopeItemId: scope(n), description: `Line ${n}`, netPence, kind });
  const view = (lines: unknown[], pending: unknown[] = []) => ({ captures: [], account: { id: scope(9), lines, pending },
    lock: { finalAccountRevisionId: scope(8), snapshot: { lines: [{ scopeItemId: scope(1), netPence: 100 }] } } }) as never;
  const clear = { undecided: 0, pending: [], drafts: [], outside: [] };
  const billed = new Set([scope(9)]);
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)]), clear)).toBe("outstanding");
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)]), clear, billed)).toBe("clear");
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)]), null, billed)).toBe("unknown");
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)]), { ...clear, undecided: 1 }, billed)).toBe("outstanding");
  // An extras invoice for an older revision doesn't cover the current one.
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)]), clear, new Set([scope(7)]))).toBe("outstanding");
  // Still waiting to join the account, or a locked line's price changed: not on the extras invoice.
  expect(extrasAfterFinal(view([line(1, 100, "baseline"), line(2, 4500)], [{ description: "Tap", netPence: 4500 }]), { ...clear, pending: [{ description: "Tap", pence: 4500 }] }, billed)).toBe("outstanding");
  expect(extrasAfterFinal(view([line(1, 200, "baseline"), line(2, 4500)]), clear, billed)).toBe("outstanding");
  // Repair delta (A8.5): an unreadable locked snapshot is unknown even with an extras invoice for this account.
  const unreadable = { captures: [], account: { id: scope(9), lines: [line(1, 100, "baseline"), line(2, 4500)], pending: [] },
    lock: { finalAccountRevisionId: scope(8), snapshot: "unreadable" } } as never;
  expect(extrasAfterFinal(unreadable, clear, billed)).toBe("unknown");
});
