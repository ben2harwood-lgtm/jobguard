import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { issueWarning, V2IssueWarning } from "./v2-issue-warning";

vi.stubGlobal("React", React);
const id = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jobId = id(1);
const baseline = { kind: "baseline", sourceId: id(20), scopeItemId: id(21), commercialRevisionId: id(22), approvalId: null, description: "Kitchen refit", netPence: 90000 } as const;
const extra = { kind: "variation", sourceId: id(30), scopeItemId: id(31), commercialRevisionId: id(32), approvalId: id(33), description: "Extra socket by the back door", netPence: 15000 } as const;
const account = (revision: string, lines: unknown[], pending: unknown[] = []) => ({ id: revision, revision: 2, sourceHash: "a".repeat(64), taxPolicyVersion: "uk-vat-20", proofStatement: null,
  totals: { net: { pence: 0, currency: "GBP" }, tax: { pence: 0, currency: "GBP" }, total: { pence: 0, currency: "GBP" } }, issueBlocked: false, findings: [], lines, proof: [], pending });
const lock = (snapshot: unknown) => ({ id: id(40), finalAccountRevisionId: id(41), sourceHash: "b".repeat(64), lockedAt: "2026-12-22T10:00:00Z", snapshot });
const view = (over: Record<string, unknown>) => ({ version: "final-account-lock.view.v1", jobId, account: account(id(41), [baseline]), lock: lock({ lines: [{ scopeItemId: baseline.scopeItemId, netPence: 90000 }] }),
  captures: [], dispositions: [], termsAccepted: true, checkStatus: "completed", invoiceGuard: null, ...over }) as never;

describe("the issue-screen line: what the final invoice leaves out", () => {
  it("says nothing when the account is still the one that was locked and nothing is waiting", () => {
    expect(issueWarning(view({}))).toEqual({ unbilled: [], changed: [], changedUnknown: false, undecided: 0 });
    expect(renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={view({})}/>)).toBe("");
  });

  it("names an extra agreed after the lock (the demo walk: £900 locked, £150 found and approved)", () => {
    const v = view({ account: account(id(50), [baseline, extra]) });
    expect(issueWarning(v)).toEqual({ unbilled: [{ description: "Extra socket by the back door", netPence: 15000 }], changed: [], changedUnknown: false, undecided: 0 });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v}/>);
    expect(html).toContain("The final invoice won&#x27;t include £150.00 (before VAT) of extras agreed or changed after you locked the final account.");
    expect(html).toContain("Once the final invoice is issued, the extras go on their own invoice below.");
    expect(html).toContain("Extra socket by the back door: £150.00");
    expect(html).toContain(`href="/jobs/${jobId}/work#final-account-title"`);
    expect(html).toContain("You can still issue the invoice now.");
  });

  it("outside review: a second extra added after one already billed went up in price names both, and the total counts the rise", () => {
    const locked = lock({ lines: [{ scopeItemId: baseline.scopeItemId, netPence: 90000 }, { scopeItemId: extra.scopeItemId, netPence: 15000 }] });
    const second = { ...extra, sourceId: id(34), scopeItemId: id(35), description: "Garden tap", netPence: 4500 };
    const v = view({ lock: locked, account: account(id(50), [baseline, { ...extra, netPence: 20000 }, second]) });
    expect(issueWarning(v)).toEqual({ unbilled: [{ description: "Garden tap", netPence: 4500 }],
      changed: [{ description: "Extra socket by the back door", lockedPence: 15000, nowPence: 20000 }], changedUnknown: false, undecided: 0 });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v}/>);
    expect(html).toContain("The final invoice won&#x27;t include £95.00 (before VAT) of extras agreed or changed after you locked the final account.");
    expect(html).toContain("Garden tap: £45.00");
    expect(html).toContain("Extra socket by the back door: £150.00 when you locked it, now £200.00");
  });

  it("names agreed extras still waiting to join the final account", () => {
    const v = view({ account: account(id(41), [baseline], [{ sourceId: id(60), description: "Garden tap", netPence: 4500 }]) });
    expect(issueWarning(v).unbilled).toEqual([{ description: "Garden tap", netPence: 4500 }]);
  });

  it("counts Final Check findings not yet answered or approved, and leaves out decided ones", () => {
    const capture = (state: string, origin = "final_review") => ({ id: id(70), description: "Look", state, origin, netPence: 15000 });
    const v = view({ captures: [capture("draft"), capture("priced"), capture("approved"), capture("rejected"), capture("draft", "builder_logged")] });
    expect(issueWarning(v).undecided).toBe(2);
    expect(renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v}/>)).toContain("Final Check found 2 things you haven&#x27;t decided yet.");
  });

  it("if the account changed after the lock but the locked lines can't be read, says it changed rather than guessing a figure", () => {
    const v = view({ account: account(id(50), [baseline, extra]), lock: lock(null) });
    expect(issueWarning(v)).toEqual({ unbilled: [], changed: [], changedUnknown: true, undecided: 0 });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v}/>);
    expect(html).toContain("The final account has changed since you locked it.");
    expect(html).not.toContain("£");
  });

  it("before a lock there is nothing to warn about the invoice", () => {
    expect(issueWarning(view({ lock: null })).unbilled).toEqual([]);
  });
});

it("shows an extra typed in lower case in the diary with a capital first letter", () => {
  const lower = { ...extra, description: "bedroom ceiling" };
  const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={view({ account: account(id(50), [baseline, lower]) })}/>);
  expect(html).toContain("Bedroom ceiling: £150.00");
});
