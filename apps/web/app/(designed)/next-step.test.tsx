import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobSummary } from "../lib/contracts";
import type { JobFacts } from "./designed-ui";
import { BAR_BACK_MS, NextStepBar, nextStep, onStepScreen, watchTyping, type NextStepInput } from "./next-step";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
afterEach(() => vi.unstubAllGlobals());

const jobId = "11111111-1111-4111-8111-111111111111";
const summary = (over: Partial<JobSummary> = {}, delivery: JobSummary["document"]["delivery"] = "not_sent"): JobSummary => ({
  id: jobId, title: "Kitchen refit", status: "quoting", customerLabel: "Sam Fictional", siteLabel: "1 Practice Road",
  document: { kind: "quote", reference: "Q-1", delivery }, ...over,
} as JobSummary);
const facts = (over: Partial<JobFacts> = {}): JobFacts => ({ agreed: 100000, payment: null, value: null, blocker: null, checksAvailable: true, ...over });
const step = (input: Partial<NextStepInput>) => nextStep({ jobId, status: "quoting", summary: summary(), facts: facts(), work: null, ...input });

it("a quote being prepared goes to pricing and sending the quote", () => {
  expect(step({ status: "draft", summary: summary({ status: "draft" }) })).toEqual({ label: "Price and send the quote", tab: "work", anchor: "#quote" });
  expect(step({})).toEqual({ label: "Price and send the quote", tab: "work", anchor: "#quote" });
});

it("a quote with no customer or site asks for them first", () => {
  for (const missing of [{ customerLabel: "Details needed" }, { siteLabel: "Details needed" }, { customerLabel: "" }]) {
    expect(step({ summary: summary(missing) })).toEqual({ label: "Add customer and site", tab: "work", anchor: `#parties-${jobId}` });
  }
});

it("a quote whose sending is unconfirmed, or already sent, is checked rather than sent again", () => {
  expect(step({ summary: summary({}, "queued") })?.label).toBe("Check the quote was sent");
  expect(step({ summary: summary({}, "outcome_unknown") })?.label).toBe("Check the quote was sent");
  expect(step({ summary: summary({}, "delivered") })).toEqual({ label: "See the sent quote", tab: "work", anchor: "#quote" });
});

it("an accepted job goes to planning the work where the Work tab has the plan, otherwise to starting it from the quote", () => {
  expect(step({ status: "accepted", planned: true })).toEqual({ label: "Plan the work", tab: "work", anchor: "#work-plan" });
  expect(step({ status: "accepted" })).toEqual({ label: "Start the job", tab: "work", anchor: "#quote" });
  expect(step({ status: "accepted", planned: false })?.anchor).toBe("#quote");
});

it("a live job with an invoice follows its payment, not the job's stored stage", () => {
  const payment = (state: NonNullable<JobFacts["payment"]>["state"]) => facts({ payment: { state, label: "", paymentStatus: "", invoiceCount: 1 } });
  const locked = { finished: true, locked: true, closed: false };
  for (const state of ["unpaid", "part_paid", "outstanding"] as const) {
    expect(step({ status: "live", work: locked, facts: payment(state) })).toEqual({ label: "Record a payment", tab: "money", anchor: "#customer-invoices" });
  }
  for (const state of ["paid", "settled", "credited", "zero_balance"] as const) {
    expect(step({ status: "live", work: locked, facts: payment(state) })).toEqual({ label: "See the money trail", tab: "money", anchor: "#customer-invoices" });
  }
  expect(step({ status: "live", work: locked, facts: payment("not_invoiced") })?.label).toBe("Issue the invoice");
  expect(step({ status: "live", work: { ...locked, closed: true }, facts: payment("paid") })).toBeNull();
});

it("work under way goes to logging an extra, also while the site-work state is still loading", () => {
  const extra = { label: "Log an extra", tab: "work", anchor: "#variations-title" };
  expect(step({ status: "live", work: { finished: false, locked: false, closed: false } })).toEqual(extra);
  expect(step({ status: "live", work: null })).toEqual(extra);
});

it("CW-28: finished on site opens the Finish and bill walk", () => {
  expect(step({ status: "live", work: { finished: true, locked: false, closed: false } }))
    .toEqual({ label: "Finish and bill", tab: "finish", anchor: "" });
});

it("a locked final account waiting on its Final Check opens the walk at Final Check; a clear one goes to issuing the invoice", () => {
  const locked = { finished: true, locked: true, closed: false };
  expect(step({ status: "live", work: locked, facts: facts({ blocker: "Waiting for the Final Check — this bill stays locked." }) }))
    .toEqual({ label: "Finish and bill", tab: "finish", anchor: "#finish-check" });
  expect(step({ status: "live", work: locked })).toEqual({ label: "Issue the invoice", tab: "money", anchor: "#customer-invoices" });
  // Checks that couldn't be read are not a clear Final Check.
  expect(step({ status: "live", work: locked, facts: facts({ checksAvailable: false }) })?.label).toBe("Finish and bill");
  expect(step({ status: "live", work: locked, facts: undefined })?.label).toBe("Finish and bill");
});

it("an invoiced job goes to recording a payment, a paid one to its money trail", () => {
  expect(step({ status: "invoiced" })).toEqual({ label: "Record a payment", tab: "money", anchor: "#customer-invoices" });
  expect(step({ status: "paid" })).toEqual({ label: "See the money trail", tab: "money", anchor: "#customer-invoices" });
});

it("a saved extra that needs review comes first", () => {
  const value = { catchAttention: [{ id: "22222222-2222-4222-8222-222222222222" }] } as unknown as JobFacts["value"];
  expect(step({ status: "live", facts: facts({ value }) }))
    .toEqual({ label: "Review the saved extra", tab: "work", anchor: "#variation-22222222-2222-4222-8222-222222222222" });
});

it("a lost or closed job shows no next step", () => {
  expect(step({ status: "lost" })).toBeNull();
  expect(step({ status: "live", work: { finished: false, locked: false, closed: true } })).toBeNull();
});

it("the bar is one plain-words link to the step, never a button that does it", () => {
  vi.stubGlobal("React", React);
  const html = renderToStaticMarkup(<NextStepBar jobId={jobId} tab="work" status="accepted" summary={summary({ status: "accepted" })} facts={facts()} planned/>);
  expect(html).toContain('aria-label="Next step"');
  expect(html).toContain(`href="/jobs/${jobId}/work#work-plan"`);
  expect(html).toContain("Plan the work →");
  expect(html).not.toContain("<button");
  expect(renderToStaticMarkup(<NextStepBar jobId={jobId} tab="work" status="lost" summary={summary({ status: "lost" })} facts={facts()}/>)).toBe("");
});

it("changes only the fragment when the step's section is on this screen, and opens the page otherwise", () => {
  expect(onStepScreen(`/jobs/${jobId}/work`, jobId, "work")).toBe(true);
  expect(onStepScreen(`/jobs/${jobId}/work/`, jobId, "work")).toBe(true);
  // CW-28: the walk sits under the Work tab, but Work's sections (an extra to review) are not on it.
  expect(onStepScreen(`/jobs/${jobId}/finish`, jobId, "work")).toBe(false);
  expect(onStepScreen(`/jobs/${jobId}/work`, jobId, "money")).toBe(false);
  expect(onStepScreen(`/jobs/other/work`, jobId, "work")).toBe(false);
});

describe("the bar and the button being pressed", () => {
  class Field { isContentEditable = false; constructor(readonly tagName: string) {} }
  class Page extends EventTarget { activeElement: unknown = new Field("BODY"); }
  const setup = () => {
    vi.useFakeTimers();
    vi.stubGlobal("HTMLElement", Field);
    const page = new Page(), shown: boolean[] = [], stop = watchTyping(page as unknown as Document, typing => shown.push(!typing));
    const focus = (tag: string) => {
      page.activeElement = new Field("BODY"); page.dispatchEvent(new Event("focusout"));
      page.activeElement = new Field(tag); page.dispatchEvent(new Event("focusin"));
    };
    return { page, stop, focus, press: (name: string, pointerId = 1) => page.dispatchEvent(Object.assign(new Event(name), { pointerId, isPrimary: pointerId === 1 || pointerId === 9 })), last: () => shown.at(-1) };
  };
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it("stays away from the press that leaves a field, however long it is held, then comes back", () => {
    const { focus, press, last } = setup();
    focus("INPUT");
    expect(last()).toBe(false);
    press("pointerdown"); focus("BUTTON");
    vi.advanceTimersByTime(5_000);
    expect(last()).toBe(false);
    press("pointerup");
    expect(last()).toBe(false);
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
  });
  it("a second finger lifting doesn't bring it back over a button the first is still holding", () => {
    const { focus, press, last } = setup();
    focus("INPUT");
    press("pointerdown", 1); focus("BUTTON"); press("pointerdown", 2); press("pointerup", 2);
    vi.advanceTimersByTime(5_000);
    expect(last()).toBe(false);
    press("pointerup", 1);
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
  });
  it("a lift the page never heard doesn't keep it away for good", () => {
    const { focus, press, last } = setup();
    focus("INPUT");
    press("pointerdown", 1); focus("BUTTON");
    press("pointerdown", 9); press("pointerup", 9);
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
  });
  it("a new press while it waits to come back holds it off again", () => {
    const { focus, press, last } = setup();
    focus("INPUT"); focus("BUTTON");
    vi.advanceTimersByTime(BAR_BACK_MS - 100);
    press("pointerdown");
    vi.advanceTimersByTime(5_000);
    expect(last()).toBe(false);
    press("pointerup");
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
  });
  it("on a phone, where focus moves after the finger lifts, the tap still lands before the bar is back", () => {
    const { focus, press, last } = setup();
    focus("TEXTAREA");
    press("pointerdown"); press("pointerup"); focus("BUTTON");
    expect(last()).toBe(false);
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
  });
  it("moving from one field to the next never shows it, and a cancelled press or an unmount leaves nothing running", () => {
    const { focus, press, last, stop } = setup();
    focus("INPUT"); focus("SELECT");
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(false);
    press("pointerdown"); focus("BUTTON"); press("pointercancel");
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(true);
    focus("INPUT"); focus("BUTTON"); stop();
    vi.advanceTimersByTime(BAR_BACK_MS);
    expect(last()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
