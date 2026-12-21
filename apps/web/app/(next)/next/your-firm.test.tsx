import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import Page from "./firm/page";
import { firmRows, NextFirm } from "./firm-screen";
import { NextJobs } from "./jobs-screen";
import { NextMoney } from "./screens";
import { NextToday } from "./today-screen";
import { stageRows } from "./job-rows";
import { featureMenu } from "../../(designed)/more/feature-menu";

vi.stubGlobal("React", React);
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../../(designed)/designed-ui", async original => {
  const real = await original<typeof import("../../(designed)/designed-ui")>();
  return { ...real,
    useWorkspace: () => [{ state: "ready", workspace: { session: { pageSession: "p", tenants: [{ id: "t", name: "Bramble" }] }, tenantId: "t", pending: 0, decisions: null } }, vi.fn()],
    useJobs: () => ({ jobs: [{ id: "job-1", title: "Kitchen", status: "accepted", customerLabel: "", siteLabel: "", document: { delivery: "not_sent" } }], failed: false }),
    useJobFacts: () => ({}), useAttention: () => ({ items: [], complete: true, loading: false, failed: false }),
  };
});
afterEach(() => vi.unstubAllEnvs());

const names = (closed: Parameters<typeof firmRows>[0], done = false) => firmRows(closed, done, () => {}).map(row => row.title);

describe("DB-C7 Your firm", () => {
  it("leaves nothing in today's list of features without a link under /next", () => {
    const html = [<NextToday key="t"/>, <NextJobs key="j"/>, <NextMoney key="m"/>, <NextFirm key="f"/>].map(element => renderToStaticMarkup(element)).join("");
    const rows = stageRows("job-1", "draft", true).flat().flatMap(row => row.href ? [row.href] : []);
    const entries = featureMenu("job-1").flatMap(stage => stage.items);
    expect(entries.length).toBeGreaterThan(30);
    for (const entry of entries) {
      // A job feature is a row on the job's own page; everything else is on one of the other /next screens.
      if (entry.onJob) expect(rows, entry.label).toContain(entry.href);
      else expect(html, entry.label).toContain(`href="${entry.href}"`);
    }
  });
  it("lists the brief's rows, with Getting started first until it is finished", () => {
    expect(names([])).toEqual(["Getting started", "Your prices", "Add prices from a list", "Your customers", "Your crew", "Merchant emails",
      "Sent messages", "Reminders", "Export for your accountant", "Firm details", "Try a practice job", "Help"]);
    expect(names([], true).at(-1)).toBe("Getting started");
  });
  it("keeps a row for a screen that is not switched on, without a link", () => {
    const crew = firmRows(["/crew"], false, () => {}).find(row => row.title === "Your crew")!;
    expect(crew.text).toBe("Not switched on for the pilot yet");
    expect(crew.href).toBeUndefined();
  });
  it.each([["1", "synthetic_demo", []], ["1", "pilot_no_charge", ["/start", "/customers/import", "/crew", "/inbound-mail", "/accounts"]]] as const)(
    "asks each of today's pages whether it is on (V2 %s, %s)", (local, env, closed) => {
      vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
      expect((Page() as React.ReactElement<{ closed: string[] }>).props.closed).toEqual(closed);
    });
});
