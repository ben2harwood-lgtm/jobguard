import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SiteExtra, sitePhotoUsesNorthside, sitePhotoRequest } from "./site-extra";

// Hook harness follows job-sources.test.tsx; effects and fetches run without a browser.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => { slots[index]!.value = value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) slots[index] = { value: fn, deps };
      return slots[index]!.value;
    },
    useEffect(fn: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) {
        slots[index] = { deps };
        effects.push(() => { old?.cleanup?.(); slots[index]!.cleanup = fn() || undefined; });
      }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("../../northside/northside-practice", () => ({ NorthsidePractice: () => null }));
vi.mock("./site-visit", () => ({ SiteVisit: () => null }));
vi.mock("./schedule-search", () => ({ ScheduleSearch: () => null }));
vi.mock("../../ui/local-dictation", () => ({ LocalDictation: () => null, localDictationNotice: "" }));
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

const jobId = "11111111-1111-4111-8111-111111111111", extraId = "22222222-2222-4222-8222-222222222222";
async function screen(role: string, historyAvailable = true, northside: boolean | "no-run" = true, mine: "list" | "refused" = "refused") {
  vi.stubGlobal("React", React);
  const fetcher = vi.fn(async (url: string) => {
    let body: unknown;
    if (url === "/api/contractor/site/jobs") body = { jobs: [{ jobId, reference: "Fictional order", openVisitId: null }] };
    else if (url === "/api/northside/extras" && northside === false) return { ok: false, status: 401, json: async () => ({ code: "UNAUTHENTICATED" }) };
    else if (url === "/api/northside/extras") body = { role, settings: northside === true ? { fictional: true } : null, extras: [{ jobId, extraId, orderReference: "Fictional order", description: "Fictional extra", state: "awaiting_approval", quotedPence: null, outcome: null, hasPhoto: false, residentConfirmed: false }] };
    else if (url === "/api/contractor/site/extras" && mine === "refused") return { ok: false, status: 403, json: async () => ({ version: "site-visit-error.v1", code: "VISIT_FORBIDDEN" }) };
    else if (url === "/api/contractor/site/extras") body = { version: "site-my-extras.v1", environment: "synthetic_demo", realExternalActions: 0, truncated: false, canRecordProceed: role === "operative", extras: [{ jobId, extraId, orderReference: "Fictional order", description: "My fictional extra", state: "logged", quotedPence: 12345, outcome: null, hasPhoto: true, residentConfirmed: true }] };
    else if (url.endsWith("/supervisor-queries")) body = { version: "site-supervisor-queries.v1", jobId, queries: [] };
    else if (url.endsWith("/proceed")) {
      if (role === "surveyor" || !historyAvailable) return { ok: false, status: 404, json: async () => ({ code: "NOT_FOUND" }) };
      body = { version: "extra-proceed-view.v1", jobId, extraId, requestId: extraId, history: [{ statementId: extraId, commandId: extraId, requestId: extraId, revisionHash: "a".repeat(64), actorMembershipId: jobId, recordedAt: "2026-11-05T12:00:00Z", reason: "Fictional urgent work" }] };
    } else throw new Error(`Unexpected fetch: ${url}`);
    return { ok: true, status: 200, json: async () => body };
  });
  vi.stubGlobal("fetch", fetcher);
  let html = "";
  for (let i = 0; i < 4; i++) {
    hooks.render(); html = renderToStaticMarkup(SiteExtra()); hooks.effects();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { html, proceedCalls: fetcher.mock.calls.filter(([url]) => url.endsWith("/proceed")), urls: fetcher.mock.calls.map(([url]) => url) };
}

it("a surveyor's My extras list never requests or alerts about forbidden proceed history", async () => {
  const { html, proceedCalls } = await screen("surveyor");
  expect(html).toContain('aria-label="My extras"');
  expect(html).toContain("Fictional extra");
  expect(html).not.toContain("Proceed history unavailable.");
  expect(html).not.toContain('aria-label="Extra proceed history"');
  expect(proceedCalls).toHaveLength(0);
});
it.each(["operative", "supervisor"])("a %s still sees proceed history", async role => {
  const { html, proceedCalls } = await screen(role);
  expect(proceedCalls).toHaveLength(1);
  expect(html).toContain('aria-label="Extra proceed history"');
  expect(html).toContain("Fictional urgent work");
  expect(html).not.toContain("Proceed history unavailable.");
  expect(html.includes("Record proceed statement")).toBe(role === "operative");
});
it("an operative still sees an alert when permitted proceed history cannot load", async () => {
  const { html, proceedCalls } = await screen("operative", false);
  expect(proceedCalls).toHaveLength(1);
  expect(html).toContain('role="alert"');
  expect(html).toContain("Proceed history unavailable.");
});

it("C4c: a member of another company loads site jobs without the Northside extras list", async () => {
  const { html } = await screen("operative", true, false);
  expect(html).not.toContain("Sign in to the practice first");
  expect(html).not.toContain('role="alert"');
  expect(html).toContain("Fictional order");
  expect(html).toContain('data-testid="my-extras-elsewhere"');
});
it("C4c: the photo request uses the contractor route for another company and keeps the Northside route for the demo", () => {
  const words = { jobId, description: "Fictional extra", note: "Fictional note" };
  expect(sitePhotoRequest(false, words)).toEqual({ url: `/api/contractor/jobs/${jobId}/site-photo`, body: JSON.stringify({ version: "site-photo-request.v1", ...words }) });
  expect(sitePhotoRequest(true, words)).toEqual({ url: "/api/northside/photo", body: JSON.stringify({ version: "northside-command.v1", ...words }) });
});
it("C4c: another company's member whose extras read answers 200 with no Northside run lists extras and uses the contractor photo route", async () => {
  const { html } = await screen("operative", true, "no-run");
  expect(html).toContain("Fictional extra");
  expect(html).not.toContain('data-testid="my-extras-elsewhere"');
  expect(html).toContain('data-photo-route="contractor"');
  expect(html).not.toContain('data-photo-route="northside"');
});
it("C4c: the Northside demo (run settings present) keeps the Northside photo route; no settings means the contractor route", async () => {
  expect((await screen("operative")).html).toContain('data-photo-route="northside"');
  hooks.reset();
  expect((await screen("operative", true, false)).html).toContain('data-photo-route="contractor"');
  expect([sitePhotoUsesNorthside({ settings: null }), sitePhotoUsesNorthside({}), sitePhotoUsesNorthside({ settings: { fictional: true } })]).toEqual([false, false, true]);
});
it("C4d: a member the Northside read refuses sees their own extras from the contractor site list", async () => {
  const { html } = await screen("operative", true, false, "list");
  expect(html).not.toContain('data-testid="my-extras-elsewhere"');
  expect(html).not.toContain('role="alert"');
  expect(html).toContain("My fictional extra");
  expect(html).toContain("Logged - waiting for a price and approval");
  expect(html).not.toContain("£"); // DB-E10b: an operative is never shown a price
  expect(html).toContain('data-photo-route="contractor"');
});
it.each(["operative", "supervisor"])("C4d: on the contractor list a %s keeps the proceed controls its role allows (#1501 Codex P2)", async role => {
  const { html, proceedCalls } = await screen(role, true, false, "list");
  expect(html).toContain("My fictional extra");
  // Only an operative records "proceeding before approval" on their own extra; nobody else asks for proceed history here.
  expect(proceedCalls).toHaveLength(role === "operative" ? 1 : 0);
  expect(html.includes('aria-label="Extra proceed history"')).toBe(role === "operative");
  expect(html.includes("Record proceed statement")).toBe(role === "operative");
  expect(html).not.toContain('role="alert"');
});
it("C4d: a Northside member never asks the contractor list", async () => {
  expect((await screen("operative")).urls).not.toContain("/api/contractor/site/extras");
});
it("DB-E10b: hiding the price is only for operatives", async () => {
  expect((await screen("supervisor", true, false, "list")).html).toContain("price £123.45");
});
