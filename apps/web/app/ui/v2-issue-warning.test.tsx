import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { issueWarning, readIssueFacts, V2IssueWarning } from "./v2-issue-warning";

vi.stubGlobal("React", React);
const id = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jobId = id(1);
const clear = { undecided: 0, pending: [], drafts: [], outside: [] };
const baseline = { kind: "baseline", sourceId: id(20), scopeItemId: id(21), commercialRevisionId: id(22), approvalId: null, description: "Kitchen refit", netPence: 90000 } as const;
const extra = { kind: "variation", sourceId: id(30), scopeItemId: id(31), commercialRevisionId: id(32), approvalId: id(33), description: "Extra socket by the back door", netPence: 15000 } as const;
const account = (revision: string, lines: unknown[], pending: unknown[] = []) => ({ id: revision, revision: 2, sourceHash: "a".repeat(64), taxPolicyVersion: "uk-vat-20", proofStatement: null,
  totals: { net: { pence: 0, currency: "GBP" }, tax: { pence: 0, currency: "GBP" }, total: { pence: 0, currency: "GBP" } }, issueBlocked: false, findings: [], lines, proof: [], pending });
const lock = (snapshot: unknown) => ({ id: id(40), finalAccountRevisionId: id(41), sourceHash: "b".repeat(64), lockedAt: "2026-12-22T10:00:00Z", snapshot });
const view = (over: Record<string, unknown>) => ({ version: "final-account-lock.view.v1", jobId, account: account(id(41), [baseline]), lock: lock({ lines: [{ scopeItemId: baseline.scopeItemId, netPence: 90000 }] }),
  captures: [], dispositions: [], termsAccepted: true, checkStatus: "completed", invoiceGuard: null, ...over }) as never;

describe("the issue-screen line: what the final invoice leaves out", () => {
  it("says nothing when the account is still the one that was locked and nothing is waiting", () => {
    expect(issueWarning(view({}))).toEqual({ unbilled: [], changed: [], changedUnknown: false });
    expect(renderToStaticMarkup(<V2IssueWarning jobId={jobId} facts={clear} view={view({})}/>)).toBe("");
  });

  it("names an extra agreed after the lock (the demo walk: £900 locked, £150 found and approved)", () => {
    const v = view({ account: account(id(50), [baseline, extra]) });
    expect(issueWarning(v)).toEqual({ unbilled: [{ description: "Extra socket by the back door", netPence: 15000 }], changed: [], changedUnknown: false });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} facts={clear} view={v}/>);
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
      changed: [{ description: "Extra socket by the back door", lockedPence: 15000, nowPence: 20000 }], changedUnknown: false });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} facts={clear} view={v}/>);
    expect(html).toContain("The final invoice won&#x27;t include £95.00 (before VAT) of extras agreed or changed after you locked the final account.");
    expect(html).toContain("Garden tap: £45.00");
    expect(html).toContain("Extra socket by the back door: £150.00 when you locked it, now £200.00");
  });

  const outcome = { pence: null, basis: "net", sources: [] };
  const value = { version: "job-value.v1", environment: "synthetic_demo", jobId, approvedExtras: outcome, approvedReductions: outcome,
    invoicedGross: outcome, recordedGross: outcome, outstandingGross: outcome, pendingExtras: [], catchAttention: [], quoteCoverage: [], blockedActions: [] };
  const finding = (n: number, disposition: string | null) => ({ signalId: id(n), signalRevision: 1, description: "Check this",
    evidence: [], comparisons: { lockedLineIds: [], baselineItemIds: [] }, disposition, answer: null });
  const completed = { state: "completed", lockId: id(40), items: [] };
  const read = (check: unknown, money: unknown = value) => vi.fn(async (path: string) => {
    if (path === `/api/jobs/${jobId}/final-check`) return check;
    if (path === `/api/jobs/${jobId}/value`) return money;
    throw new Error("Unexpected read");
  });
  const signal = new AbortController().signal;

  it("separates a proposed price from the approved total, even when both are present", async () => {
    const pending = { id: id(60), revision: 1, description: "Garden tap", pence: 4500, status: "awaiting_approval", href: "/work" };
    const v = view({ account: account(id(50), [baseline, extra], [{ sourceId: pending.id, description: pending.description, netPence: 4500 }]) });
    const facts = await readIssueFacts(v, signal, read(completed, { ...value, pendingExtras: [pending] }));
    expect(issueWarning(v).unbilled).toEqual([{ description: extra.description, netPence: 15000 }]);
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v} facts={facts}/>);
    expect(html).toContain("£150.00 (before VAT)");
    expect(html).toContain("Garden tap: £45.00");
    expect(html).toContain("Waiting for approval");
    expect(html).not.toContain("£195.00");
    const only = view({ account: account(id(41), [baseline], [{ sourceId: pending.id, description: pending.description, netPence: 4500 }]) });
    const waiting = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={only} facts={facts}/>);
    expect(waiting).toContain("Waiting for approval");
    expect(waiting).not.toContain("extras agreed");
    expect(waiting).not.toContain("own invoice");
  });

  it("counts only unanswered findings on this lock and separates manual drafts and confirmed catches", async () => {
    const capture = (state: string, origin = "final_review") => ({ id: id(70), description: "Manual tap", state, origin, netPence: null });
    const v = view({ captures: [capture("draft"), capture("priced"), capture("approved"), capture("rejected"), capture("withdrawn"), capture("draft", "builder_logged")] });
    const check = { ...completed, items: [finding(71, null), finding(72, "confirmed_extra"), finding(73, "not_chargeable")] };
    const catchRow = { id: id(74), description: "Extra pipe", revisionId: null, revision: null, pence: null, status: "needs_price", href: "/work" };
    const facts = await readIssueFacts(v, signal, read(check, { ...value, catchAttention: [catchRow] }));
    expect(facts?.undecided).toBe(1);
    expect(facts?.drafts).toEqual(["Manual tap", "Manual tap", "Extra pipe"]);
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={v} facts={facts}/>);
    expect(html).toContain("Final Check found 1 thing you haven&#x27;t decided yet.");
    expect(html).toContain("Extra pipe");
    expect((await readIssueFacts(v, signal, read(completed)))?.undecided).toBe(0);
  });

  it("flags an approved revision outside the current account only until it joins", async () => {
    const money = { ...value, approvedExtras: { pence: 15000, basis: "net", sources: [
      { id: extra.commercialRevisionId, revision: 1, label: extra.description, href: "/work" }] } };
    const facts = await readIssueFacts(view({}), signal, read(completed, money));
    expect(facts?.outside).toEqual([extra.description]);
    const v = view({ account: account(id(50), [baseline, extra]) });
    expect((await readIssueFacts(v, signal, read(completed, money)))?.outside).toEqual([]);
  });

  it("does not fetch before completion or claim a failed, wrong-job or wrong-lock read is clear", async () => {
    const fetch = read(completed);
    for (const v of [view({ lock: null }), view({ checkStatus: "pending" }), view({ checkStatus: "failed" })]) {
      expect(await readIssueFacts(v, signal, fetch)).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await readIssueFacts(view({}), signal, read({ ...completed, lockId: id(99) }))).toBeNull();
    expect(await readIssueFacts(view({}), signal, read(completed, { ...value, jobId: id(99) }))).toBeNull();
    expect(await readIssueFacts(view({}), signal, read({ ...completed, state: "failed" }))).toBeNull();
    expect(await readIssueFacts(view({}), signal, async () => { throw new Error("unavailable"); })).toBeNull();
    expect(renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={view({})} facts={undefined}/>)).toContain("Checking extras");
    expect(renderToStaticMarkup(<V2IssueWarning jobId={jobId} view={view({})} facts={null}/>)).toContain("could not be checked");
  });

  it("if the account changed after the lock but the locked lines can't be read, says it changed rather than guessing a figure", () => {
    const v = view({ account: account(id(50), [baseline, extra]), lock: lock(null) });
    expect(issueWarning(v)).toEqual({ unbilled: [], changed: [], changedUnknown: true });
    const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} facts={clear} view={v}/>);
    expect(html).toContain("The final account has changed since you locked it.");
    expect(html).not.toContain("£");
  });

  it("before a lock there is nothing to warn about the invoice", () => {
    expect(issueWarning(view({ lock: null })).unbilled).toEqual([]);
  });
});

it("shows an extra typed in lower case in the diary with a capital first letter", () => {
  const lower = { ...extra, description: "bedroom ceiling" };
  const html = renderToStaticMarkup(<V2IssueWarning jobId={jobId} facts={clear} view={view({ account: account(id(50), [baseline, lower]) })}/>);
  expect(html).toContain("Bedroom ceiling: £150.00");
});
