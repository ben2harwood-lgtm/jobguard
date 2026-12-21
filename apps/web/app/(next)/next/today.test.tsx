import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NextToday } from "./today-screen";
import { todayHeading, todayItems } from "./today-items";
import { pounds } from "./amounts";
import { attentionJobs, type Decisions, type JobFacts } from "../../(designed)/designed-ui";
import type { JobSummary } from "../../lib/contracts";

vi.stubGlobal("React", React);
const state = vi.hoisted(() => ({ jobs: [] as unknown[] | null, jobsFailed: false, facts: {} as Record<string, unknown>, failed: false, complete: true, loading: false }));
const decisions: Decisions = { counts: { mandatory: 1, advisory: 0, pending: 1 },
  decisions: [{ id: "d1", jobId: "j1", jobLabel: "Kitchen", title: "Deposit: which account?", detail: "Choose one.", classification: "mandatory", resolution: "open" }] };
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../../(designed)/designed-ui", async original => {
  const real = await original<typeof import("../../(designed)/designed-ui")>();
  return { ...real,
    useWorkspace: () => [{ state: "ready", workspace: { session: { pageSession: "p", tenants: [{ id: "t", name: "Bramble" }] }, tenantId: "t", pending: 1, decisions } }, vi.fn()],
    useJobs: () => ({ jobs: state.jobs, failed: state.jobsFailed }),
    useJobFacts: () => state.facts,
    // The real builder of To check's list, over the same jobs, decisions and facts.
    useAttention: () => ({ items: real.attentionJobs((state.jobs ?? []) as JobSummary[], decisions, state.facts as Record<string, JobFacts>), complete: state.complete, loading: state.loading, failed: state.failed }),
  };
});

const job = (id: string, title: string, status: string) => ({ id, title, status, customerLabel: "Mrs Patel" }) as unknown as JobSummary;
const row = (id: string, status: string, pence: number | null, description: string) => ({ id, status, pence, description });
const facts = (catchAttention: unknown[], blocker: string | null = null) => ({ value: { catchAttention }, blocker }) as unknown as JobFacts;
const jobs = [job("j1", "Kitchen", "accepted"), job("j2", "Hall", "live")];
const full = { j1: facts([row("a", "needs_approval", 6500, "Socket"), row("b", "ready_to_invoice", 2000, "Shelf."), row("c", "needs_price", null, "Door")], "Waiting for the Final Check"),
  j2: facts([row("d", "ready_to_invoice", 9000, "Skirting"), row("e", "needs_price", null, "Leak")]) };

beforeEach(() => Object.assign(state, { jobs, jobsFailed: false, facts: full, failed: false, complete: true, loading: false }));

describe("DB-C2 the new Today", () => {
  it("shows every item To check lists, in the brief's order", () => {
    const attention = attentionJobs(jobs, decisions, full);
    const items = todayItems(jobs, attention, full, decisions);
    expect(items.map(item => item.href).sort()).toEqual(attention.flatMap(entry => entry.links.map(link => link.href)).sort());
    expect(items.map(item => item.title)).toEqual(["An extra needs a price", "£90 agreed, not on a bill", "£20 agreed, not on a bill",
      "Deposit: which account?", "£65 extra waiting for a yes", "An extra needs a price", "The final bill is stuck"]);
    expect(items[0]).toMatchObject({ who: "Mrs Patel, Hall", sentence: "Leak", button: "Price it", href: "/jobs/j2/work#variation-e" });
    expect(items[2]!.sentence).toBe("Shelf. Before VAT.");
    expect(items[2]!.line).toBe("Mrs Patel: Shelf.");
    expect(items[1]!.line).toBe("Mrs Patel: Skirting");
    const html = renderToStaticMarkup(<NextToday/>);
    expect(html).toContain("7 things need you.");
    for (const item of items) expect(html).toContain(`href="${item.href}"`);
    expect(html).not.toContain("all clear");
    expect(html).not.toMatch(/owed|Done for you/u);
  });
  it.each([[0, "You’re all clear."], [1, "One thing needs you."], [3, "3 things need you."]])("counts %i", (count, words) => {
    expect(todayHeading(count, true)).toBe(words);
  });
  it("says all clear only when every check finished", () => {
    state.facts = {};
    const nothing = [job("j9", "Loft", "live")];
    state.jobs = nothing;
    expect(renderToStaticMarkup(<NextToday/>)).toContain("Nothing needs a decision right now.");
    Object.assign(state, { failed: true, complete: false });
    const partial = renderToStaticMarkup(<NextToday/>);
    expect(partial).toContain("We couldn’t check everything.");
    expect(partial).toContain("something may be waiting");
    expect(partial).not.toMatch(/all clear|Nothing needs/u);
    expect(todayHeading(2, false)).toBe("At least 2 things need you.");
    Object.assign(state, { jobs, facts: full });
    expect(renderToStaticMarkup(<NextToday/>)).toContain("there may be more");
  });
  it("writes pence only when there are any", () => {
    expect([pounds(18000), pounds(6450), pounds(123400), pounds(-500)]).toEqual(["£180", "£64.50", "£1,234", "-£5"]);
  });
  it("has a state for loading, no jobs and jobs that did not load", () => {
    state.loading = true;
    expect(renderToStaticMarkup(<NextToday/>)).toContain("Checking your jobs…");
    Object.assign(state, { loading: false, jobs: [], facts: {} });
    const first = renderToStaticMarkup(<NextToday/>);
    expect(first).toContain("Let’s do your first quote.");
    expect(first).toContain('href="/jobs/new"');
    Object.assign(state, { jobs: null, jobsFailed: true });
    const failed = renderToStaticMarkup(<NextToday/>);
    expect(failed).toContain("Your jobs didn’t load.");
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("all clear");
  });
});
