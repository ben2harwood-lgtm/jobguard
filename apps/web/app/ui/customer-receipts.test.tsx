import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CustomerReceipts } from "./customer-receipts";
import { forgetReceiptWrites } from "./pilot-receipts";
import { notifyInvoiceChanged } from "./customer-payment-status";
import type { PracticeReceiptView } from "../../../api/src/customer-invoice.contracts";

vi.mock("@jobguard/api/customer-invoice-contracts", () => import("../../../api/src/customer-invoice.contracts.js"));
vi.mock("./customer-payment-status", () => ({ notifyInvoiceChanged: vi.fn() }));
// Use the repository's hook-driven component test pattern, including dependency
// changes and cleanup so delayed reads/writes can be exercised without a browser.
const hooks = vi.hoisted(() => {
 let cursor = 0, slots: unknown[] = [], pending: (() => void)[] = [];
 let cleanups: (() => void)[] = [];
 const changed = (old: readonly unknown[] | undefined, next: readonly unknown[]) => !old || next.some((v, i) => !Object.is(v, old[i]));
 return {
  render() { cursor = 0; },
  reset() { cleanups.forEach(fn => fn()); cleanups = []; slots = []; pending = []; cursor = 0; },
  effects() { pending.splice(0).forEach(fn => fn()); },
  useState(initial: unknown) { const store = slots, i = cursor++; if (!(i in store)) store[i] = typeof initial === "function" ? initial() : initial; return [store[i], (v: unknown) => { store[i] = typeof v === "function" ? v(store[i]) : v; }]; },
  useRef(initial: unknown) { const i = cursor++; return slots[i] ??= { current: initial }; },
  useCallback(fn: unknown, deps: readonly unknown[]) { const i = cursor++, old = slots[i] as { deps: readonly unknown[]; fn: unknown } | undefined; if (changed(old?.deps, deps)) slots[i] = { deps, fn }; return (slots[i] as { fn: unknown }).fn; },
  useEffect(fn: () => void | (() => void), deps: readonly unknown[]) { const i = cursor++, old = slots[i] as readonly unknown[] | undefined; if (changed(old, deps)) { slots[i] = deps; pending.push(() => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); }); } },
 };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
type Element = React.ReactElement<Record<string, unknown>>;
const jobId = "18000000-0000-4000-8000-000000000001", invoiceId = "18000000-0000-4000-8000-000000000002";
const otherId = "18000000-0000-4000-8000-000000000003";
const onChanged = vi.fn(), fetch = vi.fn();
let props = { jobId, invoiceId, onChanged }, identity = "";
function nodes(node: React.ReactNode): Element[] {
 if (Array.isArray(node)) return node.flatMap(nodes);
 if (!React.isValidElement<Record<string, unknown>>(node)) return [];
 return [node, ...nodes(node.props.children as React.ReactNode)];
}
function render() {
 hooks.render();
 let tree: React.ReactNode = CustomerReceipts(props);
 if (React.isValidElement(tree) && typeof tree.type === "function" && identity !== tree.key) {
  hooks.reset(); hooks.render(); identity = tree.key ?? "";
 }
 while (React.isValidElement(tree) && typeof tree.type === "function") tree = (tree.type as (p: unknown) => React.ReactNode)(tree.props);
 hooks.effects(); return tree;
}
function input() { return nodes(render()).find(n => n.props["data-testid"] === "uiwire12-receipt-amount")!; }
function type(value: string, id = "uiwire12-receipt-amount") { const n = nodes(render()).find(n => n.props["data-testid"] === id)!; (n.props.onChange as (e: unknown) => void)({ target: { value } }); }
function button(name: string) { return nodes(render()).find(n => n.type === "button" && n.props.children === name)!; }
function click(name: string) { (button(name).props.onClick as () => void)(); }
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const response = (data: unknown) => ({ ok: true, json: async () => data });
function saved(balancePence = 108000): PracticeReceiptView {
 return { version: 1, environment: "synthetic_demo", jobId: props.jobId, invoice: { id: props.invoiceId, number: "DEMO-CUST-000001", issuedOn: "2026-11-09", recipient: "practice@example.invalid", pdfSha256: "a".repeat(64), finalAccountRevisionId: otherId, sourceHash: "b".repeat(64), netPence: 90000, taxPence: 18000, totalPence: 108000, balancePence, customerCreditPence: 0, delivery: "simulated_delivery", paidPence: Math.max(0, 108000 - balancePence) }, receipts: [], eligibleRecoveryPrincipalPence: 0, baseCreditPence: 0 };
}
function receipt(amountPence = 20000) { return { id: otherId, paidOn: "2024-02-29", amountPence, method: "bank_transfer", reference: "Fictional receipt", recordedAt: "2026-11-13T10:00:00Z", reversal: null }; }
function deferred() { let resolve!: (value: ReturnType<typeof response>) => void; const promise = new Promise<ReturnType<typeof response>>(r => { resolve = r; }); return { promise, resolve }; }
async function mount(balance = 108000) { fetch.mockResolvedValueOnce(response(saved(balance))); render(); await tick(); }
// A browser tab's session storage (round 3: a pilot payment is sent only once the tab has kept a note of it).
const tabStorage = () => { const store = new Map<string, string>(); vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } }); return store; };
beforeEach(() => { props = { jobId, invoiceId, onChanged }; identity = ""; fetch.mockReset(); onChanged.mockReset(); vi.stubGlobal("React", React); vi.stubGlobal("fetch", fetch); tabStorage(); forgetReceiptWrites(); });
afterEach(() => { hooks.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("CW-34 asks for the paid screen only when a successful receipt clears the balance", async () => {
 vi.mocked(notifyInvoiceChanged).mockClear();
 await mount();
 type("1079.99");
 fetch.mockResolvedValueOnce(response(saved(1))); click("Record practice receipt"); await tick();
 expect(notifyInvoiceChanged).not.toHaveBeenCalledWith(jobId, invoiceId);
 fetch.mockResolvedValueOnce(response(saved(0))); click("Record practice receipt"); await tick();
 expect(notifyInvoiceChanged).toHaveBeenLastCalledWith(jobId, invoiceId);
 fetch.mockResolvedValueOnce(response(saved(0))); click("Refresh receipt history"); await tick();
 expect(vi.mocked(notifyInvoiceChanged).mock.calls.filter(([, paid]) => paid === invoiceId)).toHaveLength(1);
});
it("receipt amount starts at the saved balance and preserves a typed partial payment", async () => {
 await mount(); expect(input().props.value).toBe("1080.00");
 type("123.45"); fetch.mockResolvedValueOnce(response(saved())); click("Refresh receipt history"); await tick();
 expect(input().props.value).toBe("123.45");
 type(""); fetch.mockResolvedValueOnce(response(saved(98000))); click("Refresh receipt history"); await tick();
 expect(input().props.value).toBe("");
});
it.each([[108037, "1080.37"], [1, "0.01"], [0, ""], [1000000000000, "10000000000.00"]])("formats saved balance %i exactly", async (balance, expected) => { await mount(balance as number); expect(input().props.value).toBe(expected); });
it("resets from successful partial/full receipts, credit and reversal while retaining saved payment dates", async () => {
 await mount(); type("200.00"); type("2024-02-29", "uiwire12-receipt-date");
 const partial = { ...saved(88000), receipts: [receipt()] };
 fetch.mockResolvedValueOnce(response(partial)); click("Record practice receipt"); await tick();
 expect(input().props.value).toBe("880.00"); expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ amountPence: 20000, paidOn: "2024-02-29" });
 type("77.77"); const credit = { ...partial, invoice: { ...partial.invoice, balancePence: 76000, creditedPence: 12000 } };
 fetch.mockResolvedValueOnce(response(credit)); click("Refresh receipt history"); await tick(); expect(input().props.value).toBe("77.77");
 type("760.00"); const full = { ...credit, invoice: { ...credit.invoice, balancePence: 0, paidPence: 96000 }, receipts: [receipt(), { ...receipt(76000), id: invoiceId, paidOn: "2024-03-01" }] };
 fetch.mockResolvedValueOnce(response(full)); click("Record practice receipt"); await tick(); expect(input().props.value).toBe("");
 const reversed = { ...full, invoice: { ...full.invoice, balancePence: 76000, paidPence: 20000 }, receipts: [receipt(), { ...full.receipts[1]!, reversal: { id: jobId, reason: "Fictional correction", reversedAt: "2026-11-13T11:00:00Z" } }] };
 fetch.mockResolvedValueOnce(response(reversed)); click("Reverse this receipt"); await tick(); expect(input().props.value).toBe("760.00");
 const history = nodes(render()).filter(n => n.props["data-testid"] === "uiwire12-receipt-history");
 expect(JSON.stringify(history)).toContain("2024-02-29"); expect(JSON.stringify(history)).toContain("2024-03-01");
 expect(onChanged).toHaveBeenCalledTimes(3);
});
it("reopening starts at the current balance and clears all invoice-specific state immediately", async () => {
 await mount(); type("12.00"); type("2024-02-29", "uiwire12-receipt-date");
 props = { ...props, invoiceId: otherId }; const pending = deferred(); fetch.mockReturnValueOnce(pending.promise);
 expect(nodes(render()).some(n => n.props["data-testid"] === "uiwire12-receipt-amount")).toBe(false);
 pending.resolve(response(saved(12345))); await tick(); expect(input().props.value).toBe("123.45");
 props = { ...props, invoiceId }; fetch.mockResolvedValueOnce(response(saved(88000))); render(); await tick(); expect(input().props.value).toBe("880.00");
});
it.each(["failed", "malformed", "wrong job", "wrong invoice"])("does not invent a balance after %s reads", async kind => {
 vi.useFakeTimers();
 const invalid = kind === "malformed" ? {} : kind === "wrong job" ? { ...saved(), jobId: otherId } : { ...saved(), invoice: { ...saved().invoice, id: otherId } };
 fetch.mockResolvedValue(kind === "failed" ? { ok: false } : response(invalid)); render();
 await vi.advanceTimersByTimeAsync(2000);
 expect(nodes(render()).some(n => n.props["data-testid"] === "uiwire12-receipt-amount")).toBe(false);
 expect(JSON.stringify(render())).toContain("No balance has been invented");
 fetch.mockResolvedValue(response(saved(12345))); click("Try receipt history again"); await vi.advanceTimersByTimeAsync(1); expect(input().props.value).toBe("123.45");
});
it("ignores obsolete reads and command replies after job or invoice navigation", async () => {
 const oldRead = deferred(); fetch.mockReturnValueOnce(oldRead.promise); render();
 const old = saved(); props = { ...props, jobId: otherId }; await mount(12345);
 oldRead.resolve(response(old)); await tick(); expect(input().props.value).toBe("123.45");
 const oldWrite = deferred(); fetch.mockReturnValueOnce(oldWrite.promise); click("Record practice receipt");
 props = { ...props, invoiceId: otherId }; await mount(54321);
 oldWrite.resolve(response({ ...saved(0), jobId: otherId, invoice: { ...saved(0).invoice, id: invoiceId } })); await tick();
 expect(input().props.value).toBe("543.21"); expect(onChanged).not.toHaveBeenCalled();
});
it("a stale same-invoice read cannot replace a saved command; refresh during a write cannot start a read", async () => {
 await mount(); const record = button("Record practice receipt").props.onClick as () => void;
 const read = deferred(); fetch.mockReturnValueOnce(read.promise); click("Refresh receipt history");
 const write = deferred(); fetch.mockReturnValueOnce(write.promise); record();
 click("Refresh receipt history"); expect(fetch).toHaveBeenCalledTimes(3);
 write.resolve(response({ ...saved(0), receipts: [receipt(108000)] })); await tick();
 read.resolve(response(saved())); await tick(); expect(input().props.value).toBe(""); expect(onChanged).toHaveBeenCalledTimes(1);
});
it("latest same-invoice read wins without replacing typed input", async () => {
 await mount(); type("32.10"); const first = deferred(), second = deferred();
 fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
 click("Refresh receipt history"); click("Refresh receipt history");
 second.resolve(response({ ...saved(0), invoice: { ...saved(0).invoice, customerCreditPence: 123 } })); await tick();
 first.resolve(response(saved())); await tick(); expect(input().props.value).toBe("32.10");
 expect(JSON.stringify(render())).toContain("GBP 1.23");
});
it.each(["transport", "server", "malformed", "wrong identity"])("keeps writes paused after an unknown %s result, even after refreshing", async kind => {
 await mount();
 if (kind === "transport") fetch.mockRejectedValueOnce(new Error("lost"));
 else fetch.mockResolvedValueOnce(kind === "server" ? { ok: false, status: 500 } : response(kind === "malformed" ? {} : { ...saved(), jobId: otherId }));
 click("Record practice receipt"); click("Record practice receipt"); await tick(); expect(fetch).toHaveBeenCalledTimes(2);
 fetch.mockResolvedValueOnce(response(saved(0))); click("Refresh receipt history"); await tick();
 expect(button("Record practice receipt").props.disabled).toBe(true); click("Record practice receipt"); expect(fetch).toHaveBeenCalledTimes(3);
 expect(input().props.value).toBe("1080.00");
});
it("retains amount/date validation, reversal reasons and refused-command edits", async () => {
 await mount(); type("1.001"); click("Record practice receipt"); await tick(); expect(fetch).toHaveBeenCalledTimes(1);
 type("2.00"); type("2025-02-29", "uiwire12-receipt-date"); click("Record practice receipt"); await tick(); expect(fetch).toHaveBeenCalledTimes(1);
 type("2024-02-29", "uiwire12-receipt-date"); fetch.mockResolvedValueOnce({ ok: false, status: 409 }); click("Record practice receipt"); await tick(); expect(input().props.value).toBe("2.00");
 fetch.mockResolvedValueOnce(response({ ...saved(107800), receipts: [receipt(200)] })); click("Refresh receipt history"); await tick();
 type("x", "uiwire12-reversal-reason"); click("Reverse this receipt"); await tick(); expect(fetch).toHaveBeenCalledTimes(3);
});
it("failed background reads retain saved figures and the typed amount", async () => {
 await mount(); type("42.37"); vi.useFakeTimers(); fetch.mockResolvedValue({ ok: false });
 click("Refresh receipt history"); await vi.advanceTimersByTimeAsync(2000);
 expect(input().props.value).toBe("42.37"); expect(JSON.stringify(render())).toContain("No balance has been invented");
 expect(button("Record practice receipt").props.disabled).toBe(false);
});
it("ignores a read body arriving after a command saves on the same invoice", async () => {
 await mount(); const record = button("Record practice receipt").props.onClick as () => void;
 let resolveBody!: (value: unknown) => void;
 fetch.mockResolvedValueOnce({ ok: true, json: () => new Promise(resolve => { resolveBody = resolve; }) });
 click("Refresh receipt history"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(0), receipts: [receipt(108000)] })); record(); await tick();
 resolveBody(saved()); await tick(); expect(input().props.value).toBe(""); expect(onChanged).toHaveBeenCalledTimes(1);
});
it("pilot: after an unconfirmed payment, only that exact payment can be sent again; a re-read never confirms or reopens it (A8.1)", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("200.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 expect(text()).toContain("We couldn&#x27;t confirm whether £200.00".replace("&#x27;", "'"));
 // No form to edit, so no new payment (and no new command id) can be made while this one is unconfirmed.
 expect(button("Record payment")).toBeUndefined();
 expect(nodes(render()).some(n => n.props["data-testid"] === "pilot-receipt-amount")).toBe(false);
 // A successful re-read still showing the old balance (the first command may still be running) doesn't reopen recording.
 fetch.mockResolvedValueOnce(response(saved(58000))); click("Check the payments again"); await tick();
 expect(button("Record payment")).toBeUndefined();
 expect(text()).not.toContain("Recorded £");
 // Sending again re-sends the same command id and details; the server's reply to that command is what confirms it.
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick();
 const records = posts().filter(body => String(body.version).includes("receipt.record"));
 expect(records).toHaveLength(2);
 expect(records[1]).toEqual(records[0]);
 expect(text()).toContain("Recorded £200.00.");
 click("Record another payment");
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("380.00");
});
it("pilot: an unconfirmed payment keeps its amount when another sign-in's payment changes the balance (A8.3)", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("200.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) }); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(53000), receipts: [{ ...receipt(5000), reference: "Someone else" }] })); click("Check the payments again"); await tick();
 expect(text()).not.toContain("Recorded £");
 fetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) }); click("Send the same payment again"); await tick();
 const records = posts().filter(body => String(body.version).includes("receipt.record"));
 expect(records[1]).toEqual(records[0]);
 expect(records[1]).toMatchObject({ amountPence: 20000 });
});
it("pilot: Recorded is said only for this panel's own command, never for someone else's identical payment (A8.2)", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("100.00", "pilot-receipt-amount"); type("Cash", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 // Another sign-in records £100, same date, same reference. A re-read shows it; it isn't this panel's payment.
 fetch.mockResolvedValueOnce(response({ ...saved(48000), receipts: [{ ...receipt(10000), reference: "Cash" }] })); click("Check the payments again"); await tick();
 expect(text()).not.toContain("Recorded £");
 expect(button("Send the same payment again")).toBeDefined();
});
it("pilot: an unconfirmed payment survives the panel opening again, still with its command id", async () => {
 const store = new Map<string, string>();
 vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } });
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("200.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 const first = posts()[0];
 hooks.reset(); identity = ""; await mount(58000);
 expect(button("Record payment")).toBeUndefined();
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick();
 expect(posts()[1]).toEqual(first);
 expect(text()).toContain("Recorded £200.00.");
 expect(store.size).toBe(0);
});
it("pilot: undoing a payment offers the new balance in the amount box", async () => {
 props = { ...props, pilot: true } as typeof props;
 fetch.mockResolvedValueOnce(response({ ...saved(30000), receipts: [receipt(20000)] })); render(); await tick();
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("300.00");
 fetch.mockResolvedValueOnce(response({ ...saved(50000), receipts: [{ ...receipt(20000), reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } }] }));
 click("Undo this payment"); click("Confirm undo"); await tick(); render();
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("500.00");
});

// Codex BA20 P1: an amount the builder typed is theirs. A balance change (here an undo of an earlier payment) offers the
// new balance only while the box still holds the amount offered before; a typed part payment is kept as typed.
it("pilot: a typed amount survives an undo that changes the balance, even one equal to what was owed", async () => {
 props = { ...props, pilot: true } as typeof props;
 const undone = { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" };
 const second = { ...receipt(5000), id: invoiceId, reference: "Cash" };
 fetch.mockResolvedValueOnce(response({ ...saved(25000), receipts: [receipt(20000), second] })); render(); await tick();
 const field = (id: string) => nodes(render()).find(n => n.props["data-testid"] === id)!.props.value;
 expect(field("pilot-receipt-amount")).toBe("250.00");
 type("100.00", "pilot-receipt-amount"); type("BACS 1234", "pilot-receipt-reference");
 fetch.mockResolvedValueOnce(response({ ...saved(45000), receipts: [{ ...receipt(20000), reversal: undone }, second] }));
 click("Undo this payment"); click("Confirm undo"); await tick(); render();
 expect(field("pilot-receipt-amount")).toBe("100.00");
 expect(field("pilot-receipt-reference")).toBe("BACS 1234");
 // Codex BK3: a real £450 typed against £450 owed is still the builder's: it stays £450 after another undo.
 type("450.00", "pilot-receipt-amount");
 fetch.mockResolvedValueOnce(response({ ...saved(50000), receipts: [{ ...receipt(20000), reversal: undone }, { ...second, reversal: undone }] }));
 click("Undo this payment"); click("Confirm undo"); await tick(); render();
 expect(field("pilot-receipt-amount")).toBe("450.00");
});

// Demo walk 23 Dec (coordinator): a second tap after a saved payment must never record it twice, and an overpayment is
// confirmed, not taken silently.
const posts = () => fetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST").map(([, init]) => JSON.parse(String((init as RequestInit).body)));
// The hook stand-in runs effects after each render, so a state an effect sets shows on the next one.
const text = () => { render(); return JSON.stringify(render()); };
it("pilot: after a part payment, a second tap can't record the rest as another payment; Record another payment opens a fresh one", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("200.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 const stale = button("Record payment").props.onClick as () => void;
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); stale(); stale(); await tick();
 expect(posts()).toHaveLength(1);
 expect(text()).toContain("Recorded £200.00.");
 // The live form is gone, so nothing offers the £380.00 left as a second payment.
 expect(button("Record payment")).toBeUndefined();
 expect(nodes(render()).some(n => n.props["data-testid"] === "pilot-receipt-amount")).toBe(false);
 // The double tap: the handler from before the save does nothing now.
 stale(); await tick(); expect(posts()).toHaveLength(1);
 click("Record another payment");
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("380.00");
 type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce(response({ ...saved(0), receipts: [receipt(20000), { ...receipt(38000), id: invoiceId }] })); click("Record payment"); await tick();
 expect(posts()).toHaveLength(2);
 expect(posts()[1].commandId).not.toBe(posts()[0].commandId);
 expect(text()).toContain("Recorded £380.00.");
});
it("pilot: after a full payment, the screen says it's recorded and shows no false error", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce(response({ ...saved(0), receipts: [receipt(58000)] })); click("Record payment"); await tick();
 expect(text()).toContain("Recorded £580.00.");
 expect(nodes(render()).some(n => n.props.role === "alert")).toBe(false);
 expect(button("Record payment")).toBeUndefined();
 expect(button("Record another payment")).toBeDefined();
});
it("pilot: a refused press saved nothing, so the next press is a new command; only an unknown one is sent again as it was", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("100.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce({ ok: false, status: 409 }); click("Record payment"); await tick();
 expect(text()).toContain("This payment changed since you opened it.");
 fetch.mockResolvedValueOnce({ ok: false, status: 409 }); click("Record payment"); await tick();
 expect(posts()[1].commandId).not.toBe(posts()[0].commandId);
});
it("pilot: a more-than-owed question is dropped when the balance changes, and never sends a stale amount (A8.4)", async () => {
 props = { ...props, pilot: true } as typeof props;
 const old = { ...receipt(20000), id: invoiceId, reference: "Old" };
 fetch.mockResolvedValueOnce(response({ ...saved(50000), receipts: [old] })); render(); await tick(); render();
 type("600.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 click("Record payment"); await tick();
 expect(text()).toContain("£600.00 is more than the £500.00 still owed");
 // The £200 payment is undone: £700 is owed now, so the old question goes.
 fetch.mockResolvedValueOnce(response({ ...saved(70000), receipts: [{ ...old, reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } }] }));
 click("Undo this payment"); click("Confirm undo"); await tick();
 expect(text()).not.toContain("is more than");
 expect(button("Yes, record £600.00")).toBeUndefined();
 expect(posts().filter(body => String(body.version).includes("receipt.record"))).toHaveLength(0);
});
it("pilot: undoing the payment just recorded takes back the Recorded message (A8.19)", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("200.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Record payment"); await tick();
 expect(text()).toContain("Recorded £200.00.");
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [{ ...receipt(20000), reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } }] }));
 click("Undo this payment"); click("Confirm undo"); await tick();
 expect(text()).not.toContain("Recorded £200.00.");
 expect(button("Record payment")).toBeDefined();
});
it("pilot: more than is owed asks the builder to confirm, showing what's owed and the credit it leaves; it isn't refused", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("999999.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
 expect(text()).toContain("£999,999.00 is more than the £580.00 still owed on this invoice. If you record it, £999,419.00 is kept as credit for your customer.");
 click("Change the amount"); expect(posts()).toHaveLength(0); expect(text()).not.toContain("is more than");
 click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(0), receipts: [receipt(99999900)] })); click("Yes, record £999,999.00"); await tick();
 expect(posts()).toHaveLength(1); expect(posts()[0]).toMatchObject({ amountPence: 99999900 });
 expect(text()).toContain("Recorded £999,999.00.");
});
it("pilot: after a refused press, another sign-in's payment showing on a re-read never says Recorded", async () => {
 props = { ...props, pilot: true } as typeof props;
 const old = { ...receipt(5000), id: invoiceId, reference: "Old" };
 fetch.mockResolvedValueOnce(response({ ...saved(53000), receipts: [old] })); render(); await tick(); render();
 type("100.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockResolvedValueOnce({ ok: false, status: 422, json: async () => ({}) }); click("Record payment"); await tick();
 // The next saved list (here after an undo) holds another sign-in's payment with the same details.
 fetch.mockResolvedValueOnce(response({ ...saved(48000), receipts: [{ ...old, reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } }, receipt(10000)] }));
 click("Undo this payment"); click("Confirm undo"); await tick();
 expect(text()).not.toContain("Recorded £");
});
it("pilot: while a press is unconfirmed, a different payment from another sign-in doesn't say Recorded", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 type("100.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(53000), receipts: [{ ...receipt(5000), reference: "Someone else" }] })); click("Check the payments again"); await tick();
 expect(text()).not.toContain("Recorded £");
});
it("pilot: when the amount box is refilled after the saved payments change, the next press is a new attempt", async () => {
 props = { ...props, pilot: true } as typeof props;
 const old = { ...receipt(5000), id: invoiceId, reference: "Old" };
 fetch.mockResolvedValueOnce(response({ ...saved(53000), receipts: [old] })); render(); await tick(); render();
 type("Fictional receipt", "pilot-receipt-reference");
 fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}) }); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [{ ...old, reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } }] }));
 click("Undo this payment"); click("Confirm undo"); await tick(); render();
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("580.00");
 fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}) }); click("Record payment"); await tick();
 const records = posts().filter(body => String(body.version).includes("receipt.record"));
 expect(records).toHaveLength(2);
 expect(records[1].commandId).not.toBe(records[0].commandId);
});
// Outside review round 2 (26 Dec): each of these fails on the first repair.
const sessionStore = () => {
 const store = new Map<string, string>();
 vi.stubGlobal("window", { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } } });
 return store;
};
const fill = (amount = "200.00") => { type(amount, "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date"); };
it("pilot round 2 (A8.1): a payment is kept before it is sent, so a reload while it's on its way can only send that same payment", async () => {
 const store = sessionStore();
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockReturnValueOnce(new Promise(() => {})); click("Record payment"); await tick();
 expect(store.size).toBe(1);
 const first = posts()[0];
 // A reload: the old page and every request it was waiting on are gone.
 hooks.reset(); identity = ""; forgetReceiptWrites(); await mount(58000);
 expect(button("Record payment")).toBeUndefined();
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick();
 expect(posts()[1]).toEqual(first);
 expect(store.size).toBe(0);
});
it("pilot round 2 (A8.1): a refused resend keeps the unconfirmed payment, still only as the same command", async () => {
 sessionStore();
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response(saved(58000))); click("Check the payments again"); await tick();
 fetch.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) }); click("Send the same payment again"); await tick();
 expect(button("Send the same payment again")).toBeDefined();
 expect(button("Record payment")).toBeUndefined();
 expect(posts()[1]).toEqual(posts()[0]);
});
it("pilot round 2 (A8.1): after a re-read that shows a matching payment, it can't be entered again", async () => {
 sessionStore();
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Check the payments again"); await tick();
 expect(button("It isn't in the list: enter it again")).toBeUndefined();
 expect(button("Send the same payment again")).toBeDefined();
});
it("pilot round 2 (A8.2): a saved payment whose reply can't be read never shows the old balance as what's still owed", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 const reread = deferred();
 fetch.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error("unreadable"); } }).mockReturnValueOnce(reread.promise);
 click("Record payment"); await tick();
 expect(text()).toContain("Recorded £200.00.");
 expect(text()).not.toContain("£580.00 is still owed");
 expect(text()).toContain("The amount still owed will show once the payments list has reloaded.");
 reread.resolve(response({ ...saved(38000), receipts: [receipt(20000)] })); await tick(); await tick();
 expect(text()).toContain("£380.00 is still owed on this invoice.");
});
it("pilot round 2 (A8.4): sending an unconfirmed payment again asks first when it's now more than is owed", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(8000), receipts: [{ ...receipt(50000), reference: "Someone else" }] })); click("Check the payments again"); await tick();
 click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(1);
 expect(text()).toContain("£200.00 is more than the £80.00 still owed");
 fetch.mockResolvedValueOnce(response({ ...saved(0), receipts: [{ ...receipt(50000), reference: "Someone else" }, receipt(20000)] }));
 click("Yes, record £200.00"); await tick();
 expect(posts()[1]).toEqual(posts()[0]);
});
it("pilot round 2 (A8.28): an undo whose answer is lost stops recording; a re-read that doesn't show it undone keeps it stopped", async () => {
 props = { ...props, pilot: true } as typeof props;
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); render(); await tick(); render();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Undo this payment"); click("Confirm undo"); await tick();
 expect(button("Record payment")).toBeUndefined();
 expect(text()).toContain("We couldn't confirm whether that undo was saved.");
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Check the payments again"); await tick();
 expect(button("Record payment")).toBeUndefined();
 expect(button("Send the same undo again")).toBeDefined();
});

// Outside review round 3 (R1, 26 Dec): the server is the only judge of a command it may have saved. Each of these fails on
// round 2 (5ea664124).
const undone = (r: ReturnType<typeof receipt>) => ({ ...r, reversal: { id: jobId, reason: "Recorded by mistake", reversedAt: "2026-11-14T10:00:00Z" } });
it("pilot round 3 (A8.1): a re-read that doesn't list an unconfirmed payment never lets it be dropped or entered under a new command", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 // The first command may still be on its way to the server: a list without it proves nothing.
 fetch.mockResolvedValueOnce(response(saved(58000))); click("Check the payments again"); await tick();
 expect(text()).not.toContain("enter it again");
 expect(button("Record payment")).toBeUndefined();
 expect(nodes(render()).some(n => n.props["data-testid"] === "pilot-receipt-amount")).toBe(false);
 // Only the same command can settle it; the server replays it if the first send was saved.
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(2);
 expect(posts()[1]).toEqual(posts()[0]);
});
it("pilot round 3 (A8.1): nothing is sent when the browser can't keep a note of the payment", async () => {
 vi.stubGlobal("window", { sessionStorage: { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => {} } });
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
 expect(text()).toContain("This browser can't keep a note of the payment while it is sent");
});
it("pilot round 3/4 (A8.1): a reopened panel can't send the held payment again while the first send is on its way; the first send's late answer settles it", async () => {
 const store = sessionStore();
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 const first = deferred();
 fetch.mockReturnValueOnce(first.promise); click("Record payment"); await tick();
 // The panel closes and opens again on the same page while the first send is still on its way.
 hooks.reset(); identity = ""; await mount(58000);
 expect(button("Send the same payment again").props.disabled).toBe(true);
 fetch.mockResolvedValueOnce(response(saved(58000)));
 click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(1);
 // The first send's answer comes back to the closed panel: saved. The note goes, and a fresh read shows the payment.
 first.resolve(response({ ...saved(38000), receipts: [receipt(20000)] })); await tick(); await tick();
 expect(store.size).toBe(0);
});
it("pilot round 4 (A8.1): a note the browser can't read is never written over; nothing is sent", async () => {
 // A note is there but can't be read (damaged); the browser would let it be written over.
 const store = tabStorage(); store.set(`pilot-receipt-pending:${jobId}:${invoiceId}`, "{not json");
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
 expect(text()).toContain("This browser can't keep a note of the payment while it is sent");
 expect(store.get(`pilot-receipt-pending:${jobId}:${invoiceId}`)).toBe("{not json");
 vi.stubGlobal("window", { sessionStorage: { getItem: () => { throw new Error("SecurityError"); }, setItem: () => {}, removeItem: () => {} } });
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
});
it("pilot round 5 (A8.1): a damaged undo note also stops a new payment being recorded", async () => {
 const store = tabStorage(); store.set(`pilot-receipt-undo:${jobId}:${invoiceId}`, "{not json");
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
 expect(text()).toContain("This browser can't keep a note of the payment while it is sent");
 expect(store.get(`pilot-receipt-undo:${jobId}:${invoiceId}`)).toBe("{not json");
});
it("pilot round 5 (A8.1): a payment or undo kept in the earlier note format is still held and sent again with its own command id", async () => {
 const store = tabStorage();
 store.set(`pilot-receipt-pending:${jobId}:${invoiceId}`, JSON.stringify({ commandId: "kept-payment", amountPence: 20000, paidOn: "2024-02-29", method: "bank_transfer", reference: "Fictional receipt" }));
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 expect(text()).toContain("We couldn't confirm whether £200.00");
 expect(button("Record payment")).toBeUndefined();
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick(); await tick();
 expect(posts()).toHaveLength(1);
 expect(posts()[0]).toMatchObject({ commandId: "kept-payment", amountPence: 20000 });
 expect(store.has(`pilot-receipt-pending:${jobId}:${invoiceId}`)).toBe(false);
 // An undo kept the same way.
 hooks.reset(); identity = ""; forgetReceiptWrites(); fetch.mockReset();
 store.set(`pilot-receipt-undo:${jobId}:${invoiceId}`, JSON.stringify({ commandId: "kept-undo", paymentId: otherId, reason: "Entered twice" }));
 await mount(58000);
 expect(button("Send the same undo again")).toBeDefined();
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [] })); click("Send the same undo again"); await tick(); await tick();
 expect(posts()).toHaveLength(1);
 expect(posts()[0]).toMatchObject({ commandId: "kept-undo", paymentId: otherId });
 expect(store.has(`pilot-receipt-undo:${jobId}:${invoiceId}`)).toBe(false);
});
it("pilot round 6 (A8.1): a held payment or undo is still sent again when the other note is damaged", async () => {
 const store = tabStorage();
 store.set(`pilot-receipt-pending:${jobId}:${invoiceId}`, JSON.stringify({ entry: { commandId: "held-payment", amountPence: 20000, paidOn: "2024-02-29", method: "bank_transfer", reference: "Fictional receipt" }, attempt: "a1" }));
 store.set(`pilot-receipt-undo:${jobId}:${invoiceId}`, "{not json");
 props = { ...props, pilot: true } as typeof props; await mount(58000);
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Send the same payment again"); await tick(); await tick();
 expect(posts()).toHaveLength(1);
 expect(posts()[0]).toMatchObject({ commandId: "held-payment" });
 expect(store.has(`pilot-receipt-pending:${jobId}:${invoiceId}`)).toBe(false);
 expect(store.get(`pilot-receipt-undo:${jobId}:${invoiceId}`)).toBe("{not json");
 // The other way round: a held undo with a damaged payment note.
 hooks.reset(); identity = ""; forgetReceiptWrites(); fetch.mockReset(); store.clear();
 store.set(`pilot-receipt-undo:${jobId}:${invoiceId}`, JSON.stringify({ entry: { commandId: "held-undo", paymentId: otherId, reason: "Entered twice" }, attempt: "a2" }));
 store.set(`pilot-receipt-pending:${jobId}:${invoiceId}`, "{not json");
 await mount(58000);
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [] })); click("Send the same undo again"); await tick(); await tick();
 expect(posts()).toHaveLength(1);
 expect(posts()[0]).toMatchObject({ commandId: "held-undo", paymentId: otherId });
 expect(store.has(`pilot-receipt-undo:${jobId}:${invoiceId}`)).toBe(false);
 expect(store.get(`pilot-receipt-pending:${jobId}:${invoiceId}`)).toBe("{not json");
});
it("pilot round 4 (A8.2): a reopened panel doesn't take a list read before the closed panel's payment was saved as the balance", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 const first = deferred();
 fetch.mockReturnValueOnce(first.promise); click("Record payment"); await tick();
 // The panel closes; the new one starts reading while the £200 is still on its way.
 hooks.reset(); identity = "";
 const early = deferred();
 fetch.mockReturnValueOnce(early.promise); render(); await tick();
 // The £200 is saved (its answer reaches the closed panel and clears its note), then the early read lands with £580.
 first.resolve(response({ ...saved(38000), receipts: [receipt(20000)] })); await tick();
 early.resolve(response(saved(58000))); await tick(); await tick();
 fill("500.00");
 expect(button("Record payment").props.disabled).toBe(true);
 click("Record payment"); await tick();
 expect(posts()).toHaveLength(1);
 // The panel offers to read the list again; the balance it then shows is the server's after the £200.
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] }));
 click("Check the payments again"); await tick(); await tick();
 // Now the balance is the server's £380, and £500 asks first.
 fill("500.00"); click("Record payment"); await tick();
 expect(posts()).toHaveLength(1);
 expect(text()).toContain("£500.00 is more than the £380.00 still owed");
});
it("pilot round 3 (A8.2): after a saved payment whose reply can't be read, no other payment can start until the balance is read again", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 const reread = deferred();
 fetch.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error("unreadable"); } }).mockReturnValueOnce(reread.promise);
 click("Record payment"); await tick();
 expect(button("Record another payment").props.disabled).toBe(true);
 click("Record another payment");
 expect(nodes(render()).some(n => n.props["data-testid"] === "pilot-receipt-amount")).toBe(false);
 reread.resolve(response({ ...saved(38000), receipts: [receipt(20000)] })); await tick(); await tick();
 click("Record another payment");
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("380.00");
});
it("pilot round 3 (A8.4): an unconfirmed payment can't be sent again until the balance has been read after it", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Record payment"); await tick();
 expect(button("Send the same payment again").props.disabled).toBe(true);
 click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(1);
 const reread = deferred();
 fetch.mockReturnValueOnce(reread.promise); click("Check the payments again"); await tick();
 click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(1);
 // The fresh balance shows another sign-in's £500: the resend now asks before it can make credit.
 reread.resolve(response({ ...saved(8000), receipts: [{ ...receipt(50000), reference: "Someone else" }] })); await tick(); await tick();
 click("Send the same payment again"); await tick();
 expect(posts()).toHaveLength(1);
 expect(text()).toContain("£200.00 is more than the £80.00 still owed");
});
it("pilot round 3 (A8.28): an undo with no answer replaces Recorded and its balance, and is settled only by the server", async () => {
 props = { ...props, pilot: true } as typeof props; await mount(58000); fill();
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); click("Record payment"); await tick();
 expect(text()).toContain("Recorded £200.00."); expect(text()).toContain("£380.00 is still owed on this invoice.");
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Undo this payment"); click("Confirm undo"); await tick();
 expect(text()).not.toContain("Recorded £200.00");
 expect(text()).not.toContain("is still owed");
 expect(text()).toContain("We couldn't confirm whether that undo was saved.");
 // Sending it again re-sends the same undo command; the server replays it if the first was saved.
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [undone(receipt(20000))] })); click("Send the same undo again"); await tick();
 const undos = posts().filter(body => String(body.version).includes("reverse"));
 expect(undos).toHaveLength(2);
 expect(undos[1]).toEqual(undos[0]);
 expect(button("Record payment")).toBeDefined();
 expect(nodes(render()).find(n => n.props["data-testid"] === "pilot-receipt-amount")!.props.value).toBe("580.00");
});
it("pilot round 3 (A8.28): a list showing that exact payment undone settles an unanswered undo", async () => {
 props = { ...props, pilot: true } as typeof props;
 fetch.mockResolvedValueOnce(response({ ...saved(38000), receipts: [receipt(20000)] })); render(); await tick(); render();
 fetch.mockRejectedValueOnce(new Error("lost reply")); click("Undo this payment"); click("Confirm undo"); await tick();
 fetch.mockResolvedValueOnce(response({ ...saved(58000), receipts: [undone(receipt(20000))] })); click("Check the payments again"); await tick();
 expect(text()).not.toContain("We couldn't confirm whether that undo was saved.");
 expect(button("Record payment")).toBeDefined();
});

it("reconciles a changed card balance before confirming a typed pilot payment", async () => {
 props = { ...props, pilot: true, cardBalance: 10000 } as typeof props;
 await mount(10000);
 type("50.00", "pilot-receipt-amount"); type("Fictional receipt", "pilot-receipt-reference"); type("2024-02-29", "pilot-receipt-date");
 const fresh = deferred();
 fetch.mockReturnValueOnce(fresh.promise);
 props = { ...props, cardBalance: 4000 } as typeof props;
 expect(button("Record payment").props.disabled).toBe(true);
 fresh.resolve(response({ ...saved(4000), receipts: [receipt(6000)] })); await tick();
 render(); click("Record payment"); await tick();
 expect(posts()).toHaveLength(0);
 expect(text()).toContain("£50.00 is more than the £40.00 still owed");
});

it("keeps payment enabled when the card catches up to fresh receipt history", async () => {
 props = { ...props, pilot: true, cardBalance: 10000 } as typeof props;
 await mount(4000); render();
 props = { ...props, cardBalance: 4000 } as typeof props;
 expect(button("Record payment").props.disabled).toBe(false);
 expect(fetch).toHaveBeenCalledTimes(1);
});
