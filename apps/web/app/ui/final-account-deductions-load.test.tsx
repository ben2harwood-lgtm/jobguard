import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FinalAccountDeductions, parseStageRead } from "./final-account-deductions";

// Codex Z10 P2 (28 Dec): how the final account's deductions card reads the job's invoices. A failed or odd answer says so
// instead of hiding the deposit, and an older answer never replaces a newer one.
vi.mock("./customer-payment-status", () => ({ INVOICE_CHANGED_EVENT: "invoice-changed" }));
vi.mock("./job-page-fetch", () => ({ jobPageFetch: (...args: unknown[]) => (globalThis.fetch as (...a: unknown[]) => unknown)(...args) }));
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { for (const slot of slots) slot?.cleanup?.(); cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: initial };
      return [slots[index]!.value, (value: unknown) => {
        slots[index]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[index]!.value) : value;
      }];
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
vi.mock("react", async importOriginal => ({ ...await importOriginal<typeof React>(), ...hooks }));

const jobId = "19000000-0000-4000-8000-000000000001";
const deposit = { id: "a", number: "FA-1001", netPence: "89400", taxPence: "17880", totalPence: "107280", vatNumber: "GB123456789" };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function render() {
  hooks.render();
  const tree = FinalAccountDeductions({ jobId, netPence: 306_500, taxPence: 61_300 });
  hooks.effects();
  return tree;
}
const html = (tree: React.ReactNode) => tree ? renderToStaticMarkup(tree as React.ReactElement) : "";
const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
type Element = React.ReactElement<Record<string, unknown>>;
function children(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(children);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...children(node.props.children as React.ReactNode)];
}

beforeEach(() => { vi.stubGlobal("React", React); vi.stubGlobal("window", new EventTarget()); });
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

describe("Codex Z10 P2: the deductions card's read", () => {
  it("refuses an answer it can't trust: a missing list, money that isn't whole pence, a final invoice without its figures", () => {
    expect(parseStageRead({ stageInvoices: [deposit] })).toEqual({ stageInvoices: [deposit], finalInvoice: null });
    expect(parseStageRead({})).toBeNull();
    expect(parseStageRead(null)).toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, netPence: "89.40" }] })).toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, taxPence: undefined }] })).toBeNull();
    // Codex Z12 P1: each invoice must say which VAT registration it was issued under.
    expect(parseStageRead({ stageInvoices: [{ ...deposit, vatNumber: undefined }] })).toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, vatNumber: null }] })).not.toBeNull();
    expect(parseStageRead({ stageInvoices: [], finalInvoice: { number: "FA-1002", less: [] } })).toBeNull();
    expect(parseStageRead({ stageInvoices: [], finalInvoice: { number: "FA-1002", less: "x", netDuePence: "1", taxDuePence: "0", totalDuePence: "1" } })).toBeNull();
  });
  it("a failed read says the deposit isn't taken off yet and offers to try again; the retry shows the card", async () => {
    let next = answer(500, {});
    vi.stubGlobal("fetch", vi.fn(async () => next));
    render(); await tick();
    let tree = render();
    expect(html(tree)).toContain("couldn&#x27;t load, so this total doesn&#x27;t take off any deposit or stage invoice yet");
    next = answer(200, { stageInvoices: [deposit], finalInvoice: null });
    const retry = children(tree).find(node => node.type === "button")!;
    (retry.props.onClick as () => void)(); await tick();
    tree = render();
    expect(html(tree)).toContain("Left to invoice: <strong data-testid=\"final-account-left\">£2,605.20</strong>");
  });
  it("an odd successful answer is a failure, not a blank card", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(200, { stageInvoices: "none" })));
    render(); await tick();
    expect(html(render())).toContain("final-account-deductions-failed");
  });
  it("off V2 (404) or not the owner, nothing is shown", async () => {
    for (const status of [404, 403]) {
      hooks.reset();
      vi.stubGlobal("fetch", vi.fn(async () => answer(status, {})));
      render(); await tick();
      expect(render()).toBeNull();
    }
  });
  it("an older answer still being read never replaces a newer one", async () => {
    let releaseOld!: () => void;
    const oldBody = new Promise<unknown>(resolve => { releaseOld = () => resolve({ stageInvoices: [{ ...deposit, number: "OLD-1" }] }); });
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => ++call === 1
      ? { ok: true, status: 200, json: () => oldBody }
      : answer(200, { stageInvoices: [{ ...deposit, number: "NEW-2" }] })));
    render(); await tick();
    (globalThis.window as EventTarget).dispatchEvent(Object.assign(new Event("invoice-changed"), { detail: { jobId } }));
    await tick();
    expect(html(render())).toContain("NEW-2");
    releaseOld(); await tick();
    const out = html(render());
    expect(out).toContain("NEW-2");
    expect(out).not.toContain("OLD-1");
  });
});
