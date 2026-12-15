import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    active: false,
    reset() { for (const slot of slots) slot?.cleanup?.(); cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    flush() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => { slots[index]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[index]!.value) : value; }];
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
vi.mock("react", async original => {
  const actual = await original<typeof React>();
  return {
    ...actual,
    useState: (initial: unknown) => hooks.active ? hooks.useState(initial) : actual.useState(initial),
    useRef: (initial: unknown) => hooks.active ? hooks.useRef(initial) : actual.useRef(initial),
    useCallback: (fn: unknown, deps: readonly unknown[]) => hooks.active ? hooks.useCallback(fn, deps) : actual.useCallback(fn as never, deps as never),
    useEffect: (fn: () => (() => void) | void, deps: readonly unknown[]) => hooks.active ? hooks.useEffect(fn, deps) : actual.useEffect(fn, deps),
    useContext: (context: React.Context<unknown>) => hooks.active ? (context as unknown as { _currentValue: unknown })._currentValue : actual.useContext(context),
  };
});

import { CustomerInvoices } from "../ui/customer-invoices";
import { V2InvoiceIssue } from "../ui/v2-invoice-issue";
import { InvoiceActions, JobInvoices } from "./job-invoices";

afterEach(() => { hooks.active = false; hooks.reset(); vi.unstubAllGlobals(); });

const jobId = "10000000-0000-4000-8000-000000000001";
const account = {
  id: "30000000-0000-4000-8000-000000000001", revision: 1, sourceHash: "a".repeat(64), taxPolicyVersion: "reference",
  totals: { net: { pence: 90000, currency: "GBP" as const }, tax: { pence: 18000, currency: "GBP" as const }, total: { pence: 108000, currency: "GBP" as const } },
  issueBlocked: false, findings: [], lines: [], proof: [], pending: [],
};
const lock = {
  version: "final-account-lock.view.v1" as const, jobId, account, lock: null, captures: [], dispositions: [],
  termsAccepted: false, checkStatus: null, invoiceGuard: null,
};

type Child = React.ReactElement<{ issueElsewhere?: boolean; locked?: unknown; blocked?: boolean }>;
const children = (v2: boolean) => {
  vi.stubGlobal("React", React);
  return (InvoiceActions({ jobId, account: account as never, lock: lock as never, v2 }) as React.ReactElement<{ children: Child[] }>).props.children;
};

it("on JobGuard Ultimate the VAT check panel issues the final invoice and main's issue buttons are hidden", () => {
  const actions = children(true);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([true, true]);
  expect(actions[0]!.props.locked).toBeNull();
  expect(actions[0]!.props.blocked).toBe(false);
});

it("on main both invoice issuers keep their buttons", () => {
  const actions = children(false);
  expect(actions.map(child => child.type)).toEqual([V2InvoiceIssue, CustomerInvoices, CustomerInvoices]);
  expect(actions.slice(1).map(child => child.props.issueElsewhere)).toEqual([false, false]);
});

function cardBodyChildren(tree: React.ReactElement) {
  const body = (tree.props as { children: React.ReactElement<{ children: unknown[] }> }).children;
  return body.props.children;
}

it("keeps InvoiceActions in the same child slot during a transient refresh error and retry, so child unknown-outcome guards do not remount", async () => {
  vi.stubGlobal("React", React);
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  const good = async (url: string) => ({
    ok: true, status: 200,
    json: async () => url.endsWith("/lock") ? lock : { version: 1, environment: "synthetic_demo", jobId, account },
  }) as Response;
  const fetch = vi.fn(good);
  vi.stubGlobal("fetch", fetch);
  hooks.active = true;
  const render = () => { hooks.render(); const tree = JobInvoices({ jobId }); hooks.flush(); return tree; };

  render();
  await vi.waitFor(() => {
    const [alertSlot, contentSlot] = cardBodyChildren(render());
    expect(alertSlot).toBe(false);
    expect((contentSlot as React.ReactElement).type).toBe(InvoiceActions);
  });

  // A transient 503 on refresh shows the alert in slot 0 while keeping InvoiceActions mounted in slot 1.
  fetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) } as Response);
  events.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => {
    const [alertSlot, contentSlot] = cardBodyChildren(render());
    expect(alertSlot).toBeTruthy();
    expect(renderToStaticMarkup(alertSlot as React.ReactElement)).toContain("The final account could not load.");
    expect((contentSlot as React.ReactElement).type).toBe(InvoiceActions);
  });

  // Retrying clears the alert in slot 0 and keeps InvoiceActions in slot 1 without unmounting it.
  fetch.mockImplementation(good);
  const [alertSlot] = cardBodyChildren(render());
  const retry = ((alertSlot as React.ReactElement<{ children: React.ReactElement[] }>).props.children[1] as React.ReactElement<{ onClick: () => void }>);
  retry.props.onClick();
  await vi.waitFor(() => {
    const [afterAlert, contentSlot] = cardBodyChildren(render());
    expect(afterAlert).toBe(false);
    expect((contentSlot as React.ReactElement).type).toBe(InvoiceActions);
  });
});

it.each([401, 403, 409])("clears mounted invoice actions when a refresh is refused with %i", async status => {
  vi.stubGlobal("React", React);
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  const fetch = vi.fn(async (url: string) => ({
    ok: true, status: 200,
    json: async () => url.endsWith("/lock") ? lock : { version: 1, environment: "synthetic_demo", jobId, account },
  }) as Response);
  vi.stubGlobal("fetch", fetch);
  hooks.active = true;
  const render = () => { hooks.render(); const tree = JobInvoices({ jobId }); hooks.flush(); return tree; };

  render();
  await vi.waitFor(() => expect((cardBodyChildren(render())[1] as React.ReactElement).type).toBe(InvoiceActions));

  fetch.mockResolvedValue({ ok: false, status, json: async () => ({ code: "FORBIDDEN" }) } as Response);
  events.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => {
    const [alertSlot, contentSlot] = cardBodyChildren(render());
    expect(alertSlot).toBeTruthy();
    expect(contentSlot).toBe(false);
  });
});
