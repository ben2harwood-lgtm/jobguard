import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CustomerInvoices } from "../ui/customer-invoices";
import { V2InvoiceIssue } from "../ui/v2-invoice-issue";
import { V2IssueWarning } from "../ui/v2-issue-warning";
import { InvoiceActions } from "./job-invoices";

// InvoiceActions is called as a plain function here; its one state (whether the final invoice is issued) starts unknown.
const setFinalIssued = vi.hoisted(() => () => undefined);
vi.mock("react", async importOriginal => ({ ...await importOriginal<typeof React>(), useState: (initial: unknown) => [initial, setFinalIssued] }));
vi.stubGlobal("React", React);
const jobId = "10000000-0000-4000-8000-000000000001";
const account = { id: "30000000-0000-4000-8000-000000000001", sourceHash: "a".repeat(64), issueBlocked: false } as never;
const lock = { jobId, lock: null, lockedRevision: null } as never;

type Child = React.ReactElement<{ issueElsewhere?: boolean; locked?: unknown; blocked?: boolean; finalIssued?: boolean | null; onFinalIssued?: unknown }>;
const children = (v2: boolean) => (InvoiceActions({ jobId, account, lock, v2 }) as React.ReactElement<{ children: Child[] }>).props.children;

it("on JobGuard Ultimate the VAT check panel issues the final invoice and main's issue buttons are hidden", () => {
  const [warning, ...actions] = children(true);
  // The issue-screen line sits above the panel on V2 only.
  expect(warning!.type).toBe(V2IssueWarning);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([true, true]);
  expect(actions[0]!.props.locked).toBeNull();
  expect(actions[0]!.props.blocked).toBe(false);
  // NOT-INVOICED: the panel's read of the saved invoices tells the note whether the final invoice is issued.
  expect(warning!.props.finalIssued).toBeNull();
  expect(actions[0]!.props.onFinalIssued).toBe(setFinalIssued);
});

it("on main both invoice issuers keep their buttons", () => {
  const [warning, ...actions] = children(false);
  expect(warning).toBe(false);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([false, false]);
});
