import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CustomerInvoices } from "../ui/customer-invoices";
import { V2InvoiceIssue } from "../ui/v2-invoice-issue";
import { V2IssueWarning } from "../ui/v2-issue-warning";
import { InvoiceActions } from "./job-invoices";

vi.stubGlobal("React", React);
const jobId = "10000000-0000-4000-8000-000000000001";
const account = { id: "30000000-0000-4000-8000-000000000001", sourceHash: "a".repeat(64), issueBlocked: false } as never;
const lock = { jobId, lock: null, lockedRevision: null } as never;

type Child = React.ReactElement<{ issueElsewhere?: boolean; locked?: unknown; blocked?: boolean }>;
const children = (v2: boolean) => (InvoiceActions({ jobId, account, lock, v2 }) as React.ReactElement<{ children: Child[] }>).props.children;

it("on JobGuard Ultimate the VAT check panel issues the final invoice and main's issue buttons are hidden", () => {
  const [warning, final, extra, ...actions] = children(true);
  // The issue-screen line sits above the panel on V2 only; no extras here, so no second panel.
  expect(warning!.type).toBe(V2IssueWarning);
  expect(extra).toBeFalsy();
  actions.unshift(final!);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([true, true]);
  expect(actions[0]!.props.locked).toBeNull();
  expect(actions[0]!.props.blocked).toBe(false);
});

it("on main both invoice issuers keep their buttons", () => {
  const [warning, final, extra, ...actions] = children(false);
  expect(warning).toBe(false);
  expect(extra).toBeFalsy();
  actions.unshift(final!);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([false, false]);
});

it("SUPP-INV: on V2, a final account newer than the locked one with extras agreed since gets its own invoice panel", () => {
  const scope = (n: number) => `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const line = (kind: string, n: number, netPence: number) => ({ kind, sourceId: scope(n), scopeItemId: scope(n + 1), commercialRevisionId: scope(n + 2),
    approvalId: null, description: `Line ${n}`, netPence });
  const newer = { id: "30000000-0000-4000-8000-000000000002", sourceHash: "c".repeat(64), issueBlocked: false, pending: [],
    lines: [line("baseline", 10, 90000), line("variation", 20, 15000)] };
  const locked = { jobId, account: newer, captures: [], lock: { id: "40000000-0000-4000-8000-000000000001", finalAccountRevisionId: "30000000-0000-4000-8000-000000000001",
    sourceHash: "a".repeat(64), lockedAt: "2026-12-22T10:00:00Z", snapshot: { lines: [{ scopeItemId: scope(11), netPence: 90000 }] } } } as never;
  const actions = (InvoiceActions({ jobId, account: newer as never, lock: locked, v2: true }) as React.ReactElement<{ children: Child[] }>).props.children;
  const extra = actions[2] as React.ReactElement<{ extra?: unknown }>;
  expect(extra.type).toBe(V2InvoiceIssue);
  expect(extra.props.extra).toEqual({ id: newer.id, sourceHash: newer.sourceHash });
  // Same account as locked: no extra panel.
  const same = { ...(locked as object), account: { ...newer, id: "30000000-0000-4000-8000-000000000001" } } as never;
  expect((InvoiceActions({ jobId, account: newer as never, lock: same, v2: true }) as React.ReactElement<{ children: Child[] }>).props.children[2]).toBeFalsy();
  // Extras still waiting to join the account (pending) don't open it: there is nothing on the account to bill yet.
  const waiting = { ...(locked as object), account: { ...newer, lines: [line("baseline", 10, 90000)], pending: [{ description: "Later", netPence: 5000 }] } } as never;
  expect((InvoiceActions({ jobId, account: newer as never, lock: waiting, v2: true }) as React.ReactElement<{ children: Child[] }>).props.children[2]).toBeFalsy();
  // Main never shows it.
  expect((InvoiceActions({ jobId, account: newer as never, lock: locked, v2: false }) as React.ReactElement<{ children: Child[] }>).props.children[2]).toBeFalsy();
});

it("SUPP-INV pre-review: once the final invoice is issued the issue-screen line goes, so extras already billed aren't listed again", () => {
  const children = (finalIssued: boolean) => (InvoiceActions({ jobId, account: account as never, lock: lock as never, v2: true, finalIssued }) as React.ReactElement<{ children: Child[] }>).props.children;
  expect((children(false)[0] as React.ReactElement).type).toBe(V2IssueWarning);
  expect(children(true)[0]).toBe(false);
});
