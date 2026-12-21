import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NextJobs } from "./jobs-screen";
import { jobsHeading, jobsInOrder, jobStage } from "./job-stage";
import type { JobFacts } from "../../(designed)/designed-ui";
import type { JobSummary } from "../../lib/contracts";

vi.stubGlobal("React", React);
const state = vi.hoisted(() => ({ jobs: [] as unknown[] | null, jobsFailed: false, facts: {} as Record<string, unknown>, failed: false, complete: true, loading: false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../../(designed)/designed-ui", async original => {
  const real = await original<typeof import("../../(designed)/designed-ui")>();
  return { ...real,
    useWorkspace: () => [{ state: "ready", workspace: { session: { pageSession: "p", tenants: [{ id: "t", name: "Bramble" }] }, tenantId: "t", pending: 0, decisions: null } }, vi.fn()],
    useJobs: () => ({ jobs: state.jobs, failed: state.jobsFailed }),
    useJobFacts: () => state.facts,
    useAttention: () => ({ items: real.attentionJobs((state.jobs ?? []) as JobSummary[], null, state.facts as Record<string, JobFacts>), complete: state.complete, loading: state.loading, failed: state.failed }),
  };
});

const job = (id: string, status: string, customerLabel = "Mrs Patel", title = `Job ${id}`) =>
  ({ id, title, status, customerLabel, siteLabel: "4 Elm Row", document: { kind: "unknown", reference: null, delivery: "not_sent" } }) as unknown as JobSummary;
const facts = (catchAttention: unknown[] = [], checksAvailable = true) => ({ value: { catchAttention }, blocker: null, payment: null, checksAvailable }) as unknown as JobFacts;
const extra = { id: "x", status: "needs_approval", pence: 6500, description: "Socket" };
const STATUSES = ["draft", "quoting", "accepted", "live", "invoiced", "paid", "lost"] as const;
const all = STATUSES.map(status => job(status, status));
const render = () => renderToStaticMarkup(<NextJobs planned/>);

beforeEach(() => Object.assign(state, { jobs: all, jobsFailed: false, facts: Object.fromEntries(all.map(item => [item.id, facts()])), failed: false, complete: true, loading: false }));

describe("DB-C3 the new jobs list", () => {
  it.each([["draft", 0, false], ["quoting", 0, false], ["accepted", 1, false], ["live", 2, false], ["invoiced", 4, false], ["paid", 4, true]] as const)(
    "puts %s on its stage", (status, now, done) => expect(jobStage({ status }, facts())).toEqual({ now, done }));
  it("moves a live job with an extra to Change, and gives a lost job no stage", () => {
    expect(jobStage({ status: "live" }, facts([extra]))).toEqual({ now: 3, done: false });
    expect(jobStage({ status: "lost" }, facts())).toBeNull();
  });
  it("shows each job still on with its stage and next step, in order, and leaves finished ones behind a button", () => {
    const html = render();
    expect(html).toContain("5 jobs on.");
    const links = [...html.matchAll(/href="\/jobs\/(\w+)\/overview"/gu)].map(match => match[1]);
    expect(links).toEqual(["live", "accepted", "draft", "quoting", "invoiced"]);
    for (const words of ["Log an extra", "Plan the work", "Price and send the quote", "Record a payment", 'aria-label="Run stage"', 'aria-label="Plan stage"', 'aria-label="Close stage"']) expect(html).toContain(words);
    expect(html).toContain(">Finished jobs</button>");
    expect(html).not.toContain("Find a job");
  });
  it("puts a job with something waiting first, with Today's words", () => {
    state.facts = { ...state.facts, quoting: facts([extra]) };
    const html = render();
    expect(html.indexOf('href="/jobs/quoting/overview"')).toBeLessThan(html.indexOf('href="/jobs/live/overview"'));
    expect(html).toContain("£65 extra waiting for a yes");
    expect(jobsInOrder(all, ["paid", "draft"]).map(item => item.id).slice(0, 3)).toEqual(["paid", "draft", "live"]);
  });
  it("asks who it is for, and never guesses for a job it could not check", () => {
    state.jobs = [job("a", "live", "", "Loft")];
    state.facts = { a: facts([], false) };
    Object.assign(state, { failed: true, complete: false });
    const html = render();
    expect(html).toContain("One job on.");
    expect(html).toContain("<strong>Loft</strong>");
    expect(html).toContain("Add who it’s for");
    expect(html).toContain("Couldn’t check this job");
    expect(html).not.toContain("Log an extra");
    expect(html).toContain("something may be waiting");
  });
  it("offers a search only above 8 jobs", () => {
    state.jobs = Array.from({ length: 9 }, (_, index) => job(`n${index}`, "draft"));
    state.facts = Object.fromEntries((state.jobs as JobSummary[]).map(item => [item.id, facts()]));
    expect(render()).toContain('aria-label="Find a job"');
  });
  it("counts only jobs still on", () => {
    expect([jobsHeading([]), jobsHeading([job("p", "paid")]), jobsHeading([job("a", "draft")]), jobsHeading(all)])
      .toEqual(["No jobs on yet.", "No jobs on yet.", "One job on.", "5 jobs on."]);
  });
  it("has a state for loading, no jobs and jobs that did not load", () => {
    state.loading = true;
    expect(render()).toContain("Checking your jobs…");
    Object.assign(state, { loading: false, jobs: [], facts: {} });
    const none = render();
    expect(none).toContain("No jobs yet.");
    expect(none).toContain("Say your first one and it shows up here.");
    Object.assign(state, { jobs: null, jobsFailed: true });
    expect(render()).toContain("Your jobs didn’t load.");
  });
});
