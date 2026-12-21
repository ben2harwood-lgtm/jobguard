import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NextJob } from "./job-screen";
import { GATED_JOB_PAGES, stageRows } from "./job-rows";
import Page from "./jobs/[id]/page";
import FridayUpdatePage from "../../(designed)/jobs/[id]/friday-update/page";
import HandoverPage from "../../(designed)/jobs/[id]/handover/page";
import RamsPage from "../../(designed)/jobs/[id]/rams/page";
import SnagsPage from "../../(designed)/jobs/[id]/snags/page";
import WalkPage from "../../(designed)/jobs/[id]/walk/page";
import type { JobFacts } from "../../(designed)/designed-ui";
import type { JobSummary } from "../../lib/contracts";

vi.stubGlobal("React", React);
const state = vi.hoisted(() => ({ detail: null as unknown, failed: null as string | null, facts: {} as Record<string, unknown>, attentionFailed: false }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../../(designed)/jobs-screens", async original => ({ ...await original<object>(), useJobDetail: () => ({ detail: state.detail, failed: state.failed }) }));
vi.mock("../../(designed)/designed-ui", async original => {
  const real = await original<typeof import("../../(designed)/designed-ui")>();
  return { ...real,
    useWorkspace: () => [{ state: "ready", workspace: { session: { pageSession: "p", tenants: [{ id: "t", name: "Bramble" }] }, tenantId: "t", pending: 0, decisions: null } }, vi.fn()],
    useJobFacts: () => state.facts,
    useAttention: (_: unknown, jobs: JobSummary[] | null) => ({ items: real.attentionJobs(jobs ?? [], null, state.facts as Record<string, JobFacts>), complete: true, loading: jobs === null, failed: state.attentionFailed }),
  };
});

const show = (status: string, catchAttention: unknown[] = [], checksAvailable = true, customerLabel = "Mrs Patel") => {
  const summary = { id: "j1", title: "Kitchen and hall", status, customerLabel, siteLabel: "4 Elm Row", document: { kind: "unknown", reference: null, delivery: "not_sent" } };
  state.detail = { job: { id: "j1", title: "Kitchen and hall", status, revision: 3 }, summary };
  state.facts = { j1: { value: { catchAttention }, blocker: null, payment: null, checksAvailable } };
  return renderToStaticMarkup(<NextJob jobId="j1" planned pagesOn/>);
};
const pressed = (html: string) => html.match(/aria-pressed="true"[^>]*><span[^>]*><\/span>(\w+)/u)?.[1];
const extra = { id: "x", status: "needs_approval", pence: 6500, description: "Socket" };

beforeEach(() => Object.assign(state, { detail: null, failed: null, facts: {}, attentionFailed: false }));
afterEach(() => vi.unstubAllEnvs());

describe("DB-C4 one job", () => {
  it.each([["draft", "Quote", "Price and send the quote"], ["quoting", "Quote", "Price and send the quote"], ["accepted", "Plan", "Plan the work"],
    ["live", "Run", "Log an extra"], ["invoiced", "Close", "Record a payment"], ["paid", "Close", "See the money trail"]])(
    "opens a %s job on %s with one next step", (status, stage, action) => {
      const html = show(status);
      expect(pressed(html)).toBe(stage);
      expect(html).toContain(">Mrs Patel</h1>");
      expect(html).toContain("Kitchen and hall");
      expect(html.match(/class="[^"]*press[^"]*"/gu)).toHaveLength(1);
      expect(html).toContain(`>${action}</a>`);
    });
  it("gives a lost job no next step, and offers discard only on a draft", () => {
    const lost = show("lost");
    expect(lost).not.toMatch(/class="[^"]*press/u);
    expect(lost).not.toContain("Discard this draft");
    expect(show("draft")).toContain("Discard this draft");
    expect(show("quoting")).not.toContain("Discard this draft");
  });
  it("puts what needs the builder on the button, and opens the Change stage", () => {
    const html = show("live", [extra]);
    expect(pressed(html)).toBe("Change");
    expect(html).toContain("£65 extra waiting for a yes");
    expect(html).toContain('href="/jobs/j1/work#variation-x"');
    expect(html).not.toContain(">Log an extra</a>");
  });
  it("asks who it is for and says when checks did not load", () => {
    const html = show("live", [], false, "");
    expect(html).toContain(">Kitchen and hall</h1>");
    expect(html).toContain("Add who it’s for");
    expect(html).toContain("Some checks didn’t load, so there may be more to do.");
  });
  it("has a state for opening, can’t open and didn’t load", () => {
    expect(renderToStaticMarkup(<NextJob jobId="j1"/>)).toContain("Opening the job…");
    state.failed = "forbidden";
    expect(renderToStaticMarkup(<NextJob jobId="j1"/>)).toContain("You can’t open this job.");
    state.failed = "unavailable";
    expect(renderToStaticMarkup(<NextJob jobId="j1"/>)).toContain("This job didn’t load.");
  });
  it("keeps a row for every feature, linked or not", () => {
    const off = stageRows("j1", "draft", false).flat(), on = stageRows("j1", "draft", true).flat();
    expect(off.map(row => row.title)).toEqual(on.map(row => row.title));
    expect(off.filter(row => row.text === "Not switched on for the pilot yet")).toHaveLength(GATED_JOB_PAGES.length);
    expect(stageRows("j1", "live", true).flat().map(row => row.title)).not.toContain("Check the draft");
    expect(on.filter(row => row.text === "Coming").every(row => !row.href)).toBe(true);
  });
  it.each(["synthetic_demo", "pilot_no_charge"])("matches each of today’s gated job pages in %s", async env => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", env);
    const { pagesOn } = ((await Page({ params: Promise.resolve({ id: "j1" }) })) as React.ReactElement<{ pagesOn: boolean }>).props;
    const pages = { walk: WalkPage, rams: RamsPage, "friday-update": FridayUpdatePage, snags: SnagsPage, handover: HandoverPage };
    for (const name of GATED_JOB_PAGES) {
      const open = await pages[name]({ params: Promise.resolve({ id: "j1" }) }).then(() => true, () => false);
      expect(open, name).toBe(pagesOn);
    }
  });
});
