import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Layout from "./layout";
import { NextJobs } from "./jobs-screen";
import { NextFirm, NextMoney } from "./screens";
import { NextToday } from "./today-screen";
import { featureMenu } from "../../(designed)/more/feature-menu";

vi.stubGlobal("React", React);
const { notFound } = vi.hoisted(() => ({ notFound: vi.fn(() => { throw new Error("NEXT_NOT_FOUND"); }) }));
vi.mock("next/navigation", () => ({ notFound, useRouter: () => ({ push: vi.fn() }) }));
const workspace = { session: { pageSession: "p", tenants: [{ id: "t", name: "Bramble Button Builders" }] }, tenantId: "t", pending: 0, decisions: null };
let load: { state: string; workspace?: typeof workspace };
vi.mock("../../(designed)/designed-ui", () => ({
  useWorkspace: () => [load, vi.fn()], useJobFacts: () => ({}), useAttention: () => ({ items: [], complete: true, loading: false, failed: false }),
  known: (value: string) => value, money: (pence: number) => `£${pence / 100}`,
  useJobs: () => ({ jobs: [{ id: "job-1", title: "Kitchen", status: "accepted", customerLabel: "" }], failed: false }),
  SearchEntry: () => null, MessagesEntry: () => null, SettingsPanel: () => null, StateScreen: () => <p>Today’s sign-in screen</p>,
}));

beforeEach(() => { load = { state: "ready", workspace }; });
afterEach(() => { vi.unstubAllEnvs(); notFound.mockClear(); });

describe("DB-C1 the switch", () => {
  it.each([undefined, "", "0", "true"])("is off for %o", value => {
    vi.stubEnv("JOBGUARD_NEW_DASHBOARD", value);
    expect(() => Layout({ children: "x" })).toThrow("NEXT_NOT_FOUND");
  });
  it("is on only for 1, read on each call", () => {
    vi.stubEnv("JOBGUARD_NEW_DASHBOARD", "1");
    expect(renderToStaticMarkup(Layout({ children: "x" }))).toBe("x");
    expect(notFound).not.toHaveBeenCalled();
  });
});

describe("DB-C1 the frame", () => {
  it.each([["today", <NextToday key="t"/>], ["jobs", <NextJobs key="j"/>], ["money", <NextMoney key="m"/>]] as const)("%s shows three tabs, Say it and the firm", (tab, page) => {
    const html = renderToStaticMarkup(page);
    expect(html).toContain(`data-testid="next-${tab}"`);
    for (const id of ["today", "jobs", "money"]) expect(html).toContain(`href="/next/${id}"`);
    expect(html).toMatch(new RegExp(`aria-current="page"[^>]*href="/next/${tab}"`));
    expect(html).toContain('href="/jobs/new"');
    expect(html).toContain('aria-label="Find anything"');
    expect(html).toContain(">BB<");
    expect(html).toContain('aria-label="Your firm, BB"');
    expect(html).not.toContain("/next/check");
  });
  it("has every feature in today's list on Your firm, for the first job", () => {
    const html = renderToStaticMarkup(<NextFirm/>);
    const hrefs = featureMenu("job-1").flatMap(stage => stage.items).flatMap(item => item.href ? [item.href] : []);
    expect(hrefs.length).toBeGreaterThan(20);
    for (const href of hrefs) expect(html).toContain(`href="${href.replace(/&/gu, "&amp;")}"`);
  });
  it("puts the way back on inner pages only", () => {
    expect(renderToStaticMarkup(<NextFirm/>).match(/href="\/next\/today"[^>]*>‹ Today</gu)).toHaveLength(2);
    expect(renderToStaticMarkup(<NextJobs/>)).not.toContain("‹");
  });
  it("has its own card for switching firm, at the bottom of Your firm", () => {
    const html = renderToStaticMarkup(<NextFirm/>);
    expect(html.indexOf(">Switch firm<")).toBeGreaterThan(html.lastIndexOf('href="/jobs/job-1/'));
  });
  it("never shows a result it does not have while loading or after a failure", () => {
    load = { state: "loading" };
    expect(renderToStaticMarkup(<NextToday/>)).toContain("Checking your jobs…");
    load = { state: "error" };
    const failed = renderToStaticMarkup(<NextToday/>);
    expect(failed).toContain("Try again");
    expect(failed).not.toContain("all clear");
  });
  it("keeps today's screen when signed out", () => {
    load = { state: "signed-out" };
    expect(renderToStaticMarkup(<NextToday/>)).toContain("Today’s sign-in screen");
  });
});
