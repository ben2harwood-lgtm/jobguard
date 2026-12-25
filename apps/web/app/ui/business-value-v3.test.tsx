import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { mapValueReceiptV2, mappedBusinessSummary } from "@jobguard/core";
import { BusinessFigures, BusinessValueV3 } from "./business-value-v3";
import ValuePage from "../value/page";

(globalThis as { React?: typeof React }).React = React;
const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const money = (pence: number) => ({ pence, currency: "GBP" as const });
const receipt = mapValueReceiptV2({ base: { tenantId: id(1), jobId: id(2), lockId: id(3), lockedRevisionId: id(4), lockedAt: "2026-10-01T00:00:00Z",
  foundComplete: true, checkId: id(5), checkedAt: "2026-10-02T00:00:00Z", checked: [],
  tracked: [{ id: id(7), sourceId: id(8), revisionId: id(4), netPence: 360000, invoiceId: id(9), checkId: id(13), at: "2026-10-03T00:00:00Z" }], assessments: [] },
supplier: { reason: "No supplier derivation", balances: [] }, withheld: { reason: null, balances: [
  { tenantId: id(1), jobId: id(2), derivationId: id(6), revision: 1, at: "2026-10-03T00:00:00Z", recovered: money(32000), fee: money(3211), allocationIds: [id(8)], statementHash: "a".repeat(64) }] } });
const withheld = { state: "mapped" as const, reason: null, recovered: money(32000), fee: money(3211), yoursBeforeVatAndTax: money(28789) };
const summary = mappedBusinessSummary.parse({ sourceJobIds: [id(2)], checkedCount: 0, tracked: money(360000), trackedFee: money(0),
  recovered: money(80000), fee: money(8022), yoursBeforeVatAndTax: money(71978), withheld,
  supplier: { state: "unavailable", reason: "Some job sources are unavailable", recovered: null, fee: null, yoursBeforeVatAndTax: null } });
const value = { state: "mapped" as const, summary, jobs: [{ jobId: id(2), status: "mapped", receipt }],
  subscription: [{ periodId: id(20), from: "2026-10-01", toExclusive: "2026-11-01", policyVersion: "hypothetical-v1", amount: money(4933) }] };
const feeFigures = ["£32.11", "£287.89", "£80.22", "£719.78", "£49.33", "3211"];
afterEach(() => vi.unstubAllEnvs());

it("shows every illustrated fee in practice and Enterprise", () => {
  const html = renderToStaticMarkup(<BusinessFigures value={value}/>);
  for (const figure of feeFigures) expect(html, figure).toContain(figure);
  expect(html).toContain("Subscription by billing period");
  expect(html).toContain("Illustration — proposed policy");
});
it("leaves out every fee, and every figure worked out from one, in the pilot, and keeps the rest", () => {
  const html = renderToStaticMarkup(<BusinessFigures value={value} showFees={false}/>);
  for (const figure of feeFigures) expect(html, figure).not.toContain(figure);
  expect(html).not.toMatch(/\bfee\b|fee_|subscription|yours before|proposed policy|hypothetical/iu);
  for (const kept of ["£3,600.00", "£800.00", "£320.00", "What we checked", "Supplier recoveries", "Withheld-payment recoveries", "Inspect each job below.", id(6), "Inspect receipt sources"])
    expect(html, kept).toContain(kept);
});
it.each([["1", "pilot_no_charge", false], ["1", "synthetic_demo", true], ["", "synthetic_demo", true]] as const)(
  "the page (switch %s, %s) shows fees: %s", (local, env, shown) => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
    expect(ValuePage().props).toEqual({ showFees: shown });
    // Before the figures load, or when they can't, the pilot says nothing about a subscription or success fees either.
    const html = renderToStaticMarkup(<BusinessValueV3 showFees={shown}/>);
    expect(html.includes("success fees")).toBe(shown);
    expect(html.includes("Subscription by billing period")).toBe(shown);
    expect(html).toContain("Job sources");
  });
