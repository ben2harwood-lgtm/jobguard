import * as React from "react";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobSummary } from "../../lib/contracts";

const state = vi.hoisted(() => ({ jobs: null as Partial<JobSummary>[] | null, failed: false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../designed-ui", async original => ({
  ...await original<typeof import("../designed-ui")>(),
  Screen: ({ children }: { children: (workspace: unknown) => React.ReactNode }) => children({ tenantId: "practice", pending: 0,
    session: { principal: { displayName: "Builder" }, tenants: [{ id: "practice", name: "Practice firm" }] } }),
  Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  useJobs: () => ({ jobs: state.jobs, failed: state.failed }),
}));
import { DesignedMore } from "../home-screens";
import { STAGES, featureMenu } from "./feature-menu";
import MorePage from "./page";

const APP = join(__dirname, "..", "..");
const jobId = "11111111-1111-4111-8111-111111111111";
beforeEach(() => { vi.stubGlobal("React", React); state.jobs = [{ id: jobId, title: "Kitchen splashback" }]; state.failed = false; });
afterEach(() => vi.unstubAllGlobals());

// Every element id written in the app's screens, so each menu anchor is checked against a real heading.
function ids() {
  const found = new Set<string>();
  const walk = (dir: string) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "node_modules") walk(path); continue; }
    if (!/\.tsx$/u.test(name) || /\.test\.tsx$/u.test(name)) continue;
    for (const match of readFileSync(path, "utf8").matchAll(/\bid="([a-z0-9-]+)"/gu)) found.add(match[1]!);
  } };
  walk(APP);
  return found;
}
const route = (path: string) => [join(APP, "(designed)", path, "page.tsx"), join(APP, path, "page.tsx")].some(existsSync);

// The website's "Everything it does today" list (CW-39), each with the menu entry that opens it.
const WEBSITE: [string, string][] = [
  ["Voice or typed quote, by room", "Say or type a new quote, room by room"], ["Your prices fill it in", "Your prices"],
  ["Bring your price list", "Add prices from a list"], ["Unsure figures become questions", "Unsure figures become questions"],
  ["Don't forget prompts", "Don't forget prompts"], ["Accepted by link", "Send the quote for a yes by link"],
  ["Walk the job", "Walk the job"], ["Work plan from the quote", "Work plan from the quote"],
  ["Getting started checklist", "Getting started checklist"], ["Bring your customers in", "Bring your customers in"],
  ["RAMS draft", "Risk assessment (RAMS)"], ["Certificates checklist", "Certificates checklist"],
  ["Tomorrow's check", "Tomorrow's check"], ["Apply a swap, tell people", "Swap a day and tell people"],
  ["6pm crew lists", "6pm crew lists"], ["Crew, day rates, days off", "Your crew, day rates and days off"],
  ["Materials without waste", "Materials without waste"], ["Questions that chase themselves", "Questions that chase themselves"],
  ["Extras approved by link", "Extras approved by link"], ["Your words kept", "Your words kept"],
  ["Payment schedule", "Payment schedule"], ["Job profit so far", "Job profit so far"],
  ["Agreed against billed", "Agreed against billed"], ["Friday update", "Friday update for the customer"],
  ["Snag list and register", "Snag list"], ["Handover pack", "Handover pack"],
  ["Final account and lock", "Final account and lock"], ["Final Check", "Final Check"],
  ["Accounts export", "Export for your accounts"], ["Records kept properly", "Records kept properly"],
];

describe("CW-27 everything on, in job order", () => {
  it("has the five stages in job order, and every one of the website's 30 features once", () => {
    const menu = featureMenu(jobId);
    expect(menu.map(stage => stage.title)).toEqual(["Quote", "Plan", "Run", "Change", "Close"]);
    const labels = menu.flatMap(stage => stage.items.map(item => item.label));
    expect(new Set(labels).size).toBe(labels.length);
    expect(WEBSITE).toHaveLength(30);
    for (const [feature, label] of WEBSITE) expect(labels, feature).toContain(label);
    // CW-40a: the set-up screens the website sells are listed too.
    for (const label of ["Your firm details", "Forwarded merchant mail"]) expect(labels).toContain(label);
  });
  it("every entry opens a screen that exists, and every job section it names is a real heading", () => {
    const known = ids();
    for (const { items } of featureMenu(jobId, { practice: true })) for (const item of items) {
      const url = new URL(item.href!, "https://app.invalid");
      const path = url.pathname.replace(jobId, "[id]").slice(1);
      expect(route(path), `${item.label}: ${url.pathname}`).toBe(true);
      if (url.hash) expect(known.has(url.hash.slice(1)), `${item.label}: ${url.hash}`).toBe(true);
      expect(item.href!.startsWith(`/jobs/${jobId}/`)).toBe(item.onJob);
    }
  });
  it("with no job yet, the job features say so instead of linking nowhere", () => {
    const items = featureMenu(null).flatMap(stage => stage.items);
    expect(items.filter(item => item.onJob).every(item => item.href === null)).toBe(true);
    expect(items.filter(item => !item.onJob).every(item => item.href !== null)).toBe(true);
  });
  it("More shows the five stage headings first, then each entry as a link, with no Enterprise or practice-only views and no Plans", () => {
    const html = renderToStaticMarkup(<DesignedMore v2/>);
    const nav = html.slice(html.indexOf('aria-label="Stages of a job"'), html.indexOf("</nav>"));
    expect([...nav.matchAll(/href="#stage-([a-z]+)">([A-Za-z]+)</gu)].map(match => match[2])).toEqual(STAGES.map(([, title]) => title));
    for (const [, label] of WEBSITE) expect(html).toContain(`<strong>${label.replace("'", "&#x27;")}</strong>`);
    expect(html).toContain(`href="/jobs/${jobId}/work#work-plan"`);
    for (const gone of ["/plans", "/admin/contractor", "/contractor/", "/demo-s", "/practice-company", "/practice-bank", "/classic", "Contractor"])
      expect(html).not.toContain(gone);
  });
  it("job features open the job the builder picks", () => {
    state.jobs = [{ id: jobId, title: "Kitchen splashback" }, { id: "22222222-2222-4222-8222-222222222222", title: "Hall decorating" }];
    const html = renderToStaticMarkup(<DesignedMore v2/>);
    expect(html).toContain(">Kitchen splashback</option><option value=\"22222222-2222-4222-8222-222222222222\">Hall decorating</option>");
    expect(html).toContain(`href="/jobs/${jobId}/snags"`);
    state.jobs = [];
    expect(renderToStaticMarkup(<DesignedMore v2/>)).toContain("Job features open a job once you have one.");
  });
  it("the practice job entry shows only where the server offers practice, as Today's offer does", () => {
    const practiceEntry = 'href="/practice-job"';
    const labels = (practice: boolean) => featureMenu(jobId, { practice }).flatMap(stage => stage.items.map(item => item.href));
    expect(labels(true)).toContain("/practice-job");
    expect(labels(false)).not.toContain("/practice-job");
    expect(featureMenu(jobId).flatMap(stage => stage.items.map(item => item.href))).not.toContain("/practice-job");
    // The More page lists it from the same server check that gates Today's offer and /practice-job itself.
    const before = process.env.JOBGUARD_LOCAL_V2;
    try {
      process.env.JOBGUARD_LOCAL_V2 = "1";
      expect(MorePage().props).toEqual({ v2: true });
      expect(renderToStaticMarkup(<DesignedMore v2/>)).toContain(practiceEntry);
      for (const flag of [undefined, "", "0", "true"]) {
        if (flag === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = flag;
        expect(MorePage().props).toEqual({ v2: false });
      }
      expect(renderToStaticMarkup(<DesignedMore/>)).not.toContain(practiceEntry);
    } finally {
      if (before === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = before;
    }
  });
  it("the older build keeps its own More page", () => {
    const html = renderToStaticMarkup(<DesignedMore/>);
    expect(html).toContain("One job. Seven ways profit escapes.");
    expect(html).not.toContain('href="/plans"');
  });
});
