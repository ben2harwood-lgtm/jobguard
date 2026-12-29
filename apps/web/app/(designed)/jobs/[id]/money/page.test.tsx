import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => jar.names.includes(name) ? { value: "x" } : undefined }) }));
vi.mock("../../../jobs-screens", () => ({ DesignedJob: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("../../../job-invoices", () => ({ JobInvoices: () => <p>invoices card</p> }));
vi.mock("../../../designed-ui", () => ({ Legacy: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("../../../../ui/job-value", () => ({ ValuePage: () => <p>money position</p> }));
vi.mock("../../../../ui/v2-payment-schedule", () => ({ V2PaymentSchedule: () => <p>payment schedule</p> }));
vi.mock("../../../../ui/mapped-value-receipt", () => ({ JobMappedValue: () => <p>value receipt</p> }));
vi.mock("../../../job-profit-card", () => ({ JobProfitCard: () => <p>profit so far</p> }));
import JobMoneyPage from "./page";
import JobValuePage from "../../../../jobs/[id]/value/page";

(globalThis as { React?: typeof React }).React = React;
const job = { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) };
const mode = (local: string, env: string) => { vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env); };
afterEach(() => { vi.unstubAllEnvs(); jar.names = []; });

// Opening-day rehearsal, 24 Dec: the pilot asked for the value receipt, was refused, and showed "Value sources are
// unavailable" on every job. Its fees illustrate a proposed policy and the pilot charges nothing, so it is never asked for.
it.each([["Money tab", JobMoneyPage], ["job value page", JobValuePage]] as const)("never mounts the value receipt on the pilot's %s", async (_name, Page) => {
  mode("1", "pilot_no_charge");
  for (const names of [["jg_session"], ["jobguard_session", "jg_session"], ["jobguard_session"]]) {
    jar.names = names;
    expect(renderToStaticMarkup(await Page(job))).not.toContain("value receipt");
  }
  jar.names = ["jobguard_session", "jg_session"];
  expect(renderToStaticMarkup(await Page(job))).toContain("money position");
});
it.each([["the rehearsal", "1", "synthetic_demo"], ["Enterprise practice", "", "synthetic_demo"], ["pilot mode without the Commercial switch", "", "pilot_no_charge"]] as const)(
  "keeps the value receipt in %s", async (_name, local, env) => {
    mode(local, env);
    for (const names of [["jg_session"], ["jobguard_session"]]) {
      jar.names = names;
      expect(renderToStaticMarkup(await JobMoneyPage(job))).toContain("value receipt");
      expect(renderToStaticMarkup(await JobValuePage(job))).toContain("value receipt");
    }
  });

// PILOT-SCHEDULE-CARD: the payment plan (deposit and stage drafts, each issued from its card) is the pilot's only way to
// make a deposit invoice, so it shows in the pilot as in the rehearsal. The profit card's read stays rehearsal-only.
it.each([["the pilot", "pilot_no_charge", false], ["the rehearsal", "synthetic_demo", true]] as const)(
  "shows the payment schedule to a practice session in %s", async (_name, env, profit) => {
    mode("1", env);
    for (const names of [["jg_session"], ["jobguard_session", "jg_session"]]) {
      jar.names = names;
      const html = renderToStaticMarkup(await JobMoneyPage(job));
      expect(html).toContain("payment schedule");
      expect(html.includes("profit so far")).toBe(profit);
    }
    jar.names = ["jobguard_session"];
    expect(renderToStaticMarkup(await JobMoneyPage(job))).not.toContain("payment schedule");
  });
it.each([["without the Commercial switch", "", "pilot_no_charge"], ["outside the V2 modes", "1", "production_billing"]] as const)(
  "never shows the payment schedule %s", async (_name, local, env) => {
    mode(local, env); jar.names = ["jg_session"];
    const html = renderToStaticMarkup(await JobMoneyPage(job));
    expect(html).not.toContain("payment schedule");
    expect(html).not.toContain("profit so far");
  });
