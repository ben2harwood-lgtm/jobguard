import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CustomerInvoices } from "../ui/customer-invoices";
import { InvoiceActions } from "./job-invoices";

vi.stubGlobal("React", React);
const jobId = "10000000-0000-4000-8000-000000000001";
const account = { id: "30000000-0000-4000-8000-000000000001", sourceHash: "a".repeat(64), issueBlocked: false } as never;
const lock = { jobId, lock: null, lockedRevision: null } as never;

it("on JobGuard Ultimate Money holds both invoice issuers and says what comes next, with nothing to press", () => {
  const markup = renderToStaticMarkup(<InvoiceActions jobId={jobId} account={account} lock={lock} v2/>);
  expect(markup).toContain('data-testid="money-invoice-held"');
  expect(markup).toContain("Issuing the final invoice on this job comes next, so there is nothing to press here yet.");
  expect(markup).not.toContain("<button");
  expect(markup).not.toMatch(/Issue (and simulate|final|supplementary)/u);
});

it("on main both invoice issuers stay", () => {
  const actions = InvoiceActions({ jobId, account, lock, v2: false }) as React.ReactElement<{ children: React.ReactElement[] }>;
  expect(actions.props.children.map(child => child.type)).toEqual([CustomerInvoices, CustomerInvoices]);
});
