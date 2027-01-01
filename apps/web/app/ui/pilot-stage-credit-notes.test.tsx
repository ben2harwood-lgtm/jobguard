import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PilotStageCreditNotes, STAGE_CREDIT_WORDS, stageCreditRefusal } from "./pilot-stage-credit-notes";

// CREDIT-NOTE B (2373): the credit note form on an issued deposit or stage invoice. The builder sees the figures before
// anything is issued, a lost answer re-sends the same command, and it is not offered after the final invoice.
const changed = vi.hoisted(() => ({ count: 0 }));
vi.mock("./customer-payment-status", () => ({ INVOICE_CHANGED_EVENT: "invoice-changed", notifyInvoiceChanged: () => { changed.count++; } }));
vi.mock("@jobguard/api/customer-invoice-contracts", () => import("../../../api/src/customer-invoice.contracts.js"));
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
const stageId = "19000000-0000-4000-8000-0000000000aa";
const creditId = "19000000-0000-4000-8000-0000000000cc";
const stage = (over: Record<string, unknown> = {}) => ({ id: stageId, number: "FA-1001", vatNumber: "GB123456789", netPence: "89400",
  taxPence: "17880", totalPence: "107280", creditedNetPence: "0", creditedTaxPence: "0", balancePence: "107280", creditPence: "0",
  creditable: true, credits: [] as unknown[], ...over });
const credit = { id: creditId, number: "FA-1002", issuedOn: "2026-12-28", reason: "Wrong tiles priced", netPence: "10000",
  taxPence: "2000", totalPence: "12000", paper: true };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
let onChanged = 0;
function render() {
  hooks.render();
  const tree = PilotStageCreditNotes({ jobId, stageInvoiceId: stageId, onChanged: () => { onChanged++; } });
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
const button = (tree: React.ReactNode, text: string) => children(tree).find(node => node.type === "button" && node.props.children === text);
const press = async (tree: React.ReactNode, text: string) => { (button(tree, text)!.props.onClick as () => void)(); await tick(); await tick(); };
const type = (tree: React.ReactNode, testId: string, value: string) =>
  (children(tree).find(node => node.props["data-testid"] === testId)!.props.onChange as (e: unknown) => void)({ target: { value } });

let view: { stageInvoices: unknown[]; finalInvoice: unknown };
let posts: Record<string, unknown>[];
let issueAnswers: { status: number; body?: unknown }[];
let previewGate: Promise<void> | null;
beforeEach(() => {
  vi.stubGlobal("React", React); vi.stubGlobal("window", new EventTarget());
  hooks.reset(); onChanged = 0; changed.count = 0; posts = []; issueAnswers = []; previewGate = null;
  view = { stageInvoices: [stage()], finalInvoice: null };
  vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) => {
    if (init?.method !== "POST") return answer(200, view);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push(body);
    if (body.version === "v2-stage-invoice.credit-preview.v1") {
      if (previewGate) await previewGate;
      return answer(200, { stageInvoiceId: stageId, invoiceNumber: "FA-1001", vatNumber: "GB123456789", netPence: "10000",
        taxPence: "2000", totalPence: "12000", leftNetPence: "79400" });
    }
    const next = issueAnswers.shift() ?? { status: 200 };
    if (next.body === "unreadable") return { ok: true, status: next.status, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } };
    return answer(next.status, next.body ?? { credit, ...view });
  }));
});
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

async function openAndPreview() {
  let tree = render(); await tick(); tree = render();
  await press(tree, STAGE_CREDIT_WORDS.open); tree = render();
  type(tree, "pilot-stage-credit-net", "100.00"); type(tree, "pilot-stage-credit-reason", "  Wrong tiles priced "); tree = render();
  await press(tree, "Preview the credit note");
  return render();
}

describe("CREDIT-NOTE B: the credit note form on an issued deposit or stage invoice", () => {
  it("shows the figures before issuing, then issues exactly what was previewed", async () => {
    let tree = await openAndPreview();
    expect(posts[0]).toEqual({ version: "v2-stage-invoice.credit-preview.v1", stageInvoiceId: stageId, netPence: 10000 });
    const page = html(tree);
    expect(page).toContain("Left to credit on this invoice: £894.00 before VAT");
    expect(page).toContain("VAT taken off</dt><dd>£20.00");
    expect(page).toContain("£120.00");
    view = { stageInvoices: [stage({ creditedNetPence: "10000", creditedTaxPence: "2000", balancePence: "95280", credits: [credit] })], finalInvoice: null };
    await press(tree, "Issue this credit note"); tree = render();
    expect(posts[1]).toMatchObject({ version: "v2-stage-invoice.credit.v1", stageInvoiceId: stageId, netPence: 10000, taxPence: 2000,
      reason: "Wrong tiles priced" });
    expect(posts[1]!.commandId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(html(tree)).toContain("Credit note FA-1002");
    expect(html(tree)).toContain(`/api/jobs/${jobId}/stage-invoices/${creditId}/pdf`);
    expect(onChanged).toBe(1);
    expect(changed.count).toBe(1);
  });

  it("an answer that is lost keeps the same command, so pressing Issue again can't issue twice", async () => {
    let tree = await openAndPreview();
    issueAnswers.push({ status: 503, body: { code: "STAGE_INVOICES_UNAVAILABLE" } });
    await press(tree, "Issue this credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.unconfirmed);
    await press(tree, "Issue this credit note");
    expect(posts.filter(body => body.version === "v2-stage-invoice.credit.v1").map(body => body.commandId))
      .toEqual([posts[1]!.commandId, posts[1]!.commandId]);
    expect(onChanged).toBe(1);
  });

  it("Codex BC1/BA3 P1: a 200 whose body can't be read keeps the same command, so Issue again replays it", async () => {
    let tree = await openAndPreview();
    issueAnswers.push({ status: 200, body: "unreadable" }, { status: 200, body: { credit } });
    await press(tree, "Issue this credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.unconfirmed);
    // A body that reads but isn't the expected shape is the same: unknown, so the command is kept.
    await press(tree, "Issue this credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.unconfirmed);
    await press(tree, "Issue this credit note"); tree = render();
    const ids = posts.filter(body => body.version === "v2-stage-invoice.credit.v1").map(body => body.commandId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(onChanged).toBe(1);
  });

  it("Codex BC1/BA3 P2: a preview that comes back after the amount was changed is dropped, and the inputs are locked while it runs", async () => {
    let tree = render(); await tick(); tree = render();
    await press(tree, STAGE_CREDIT_WORDS.open); tree = render();
    type(tree, "pilot-stage-credit-net", "100.00"); type(tree, "pilot-stage-credit-reason", "Wrong tiles priced"); tree = render();
    let release!: () => void;
    previewGate = new Promise(resolve => { release = resolve; });
    (button(tree, "Preview the credit note")!.props.onClick as () => void)(); await tick(); tree = render();
    expect(children(tree).find(node => node.props["data-testid"] === "pilot-stage-credit-net")!.props.disabled).toBe(true);
    type(tree, "pilot-stage-credit-net", "10.00");
    release(); await tick(); await tick(); tree = render();
    expect(children(tree).some(node => node.props["data-testid"] === "pilot-stage-credit-preview")).toBe(false);
    expect(button(tree, "Issue this credit note")).toBeUndefined();
  });

  it("hides the old refund while rechecking a payment reversed in another tab", async () => {
    view = { stageInvoices: [stage({ creditedNetPence: "10000", creditedTaxPence: "2000", balancePence: "0", creditPence: "12000",
      credits: [credit] })], finalInvoice: null };
    render(); await tick();
    expect(html(render())).toContain("The customer has paid £120.00 more");
    view = { stageInvoices: [stage({ creditedNetPence: "10000", creditedTaxPence: "2000", balancePence: "95280", creditPence: "0",
      credits: [credit] })], finalInvoice: null };
    globalThis.window.dispatchEvent(new Event("focus"));
    expect(html(render())).not.toContain("more than this invoice now comes to");
    await tick();
    expect(html(render())).not.toContain("more than this invoice now comes to");
  });

  it("Codex BC1/BA3 P1: a receipt undone elsewhere reads the invoice again; the refund line is hidden until it has", async () => {
    view = { stageInvoices: [stage({ creditedNetPence: "10000", creditedTaxPence: "2000", balancePence: "0", creditPence: "12000",
      credits: [credit] })], finalInvoice: null };
    let tree = render(); await tick(); tree = render();
    expect(html(tree)).toContain("The customer has paid £120.00 more than this invoice now comes to");
    // The receipt was undone: nothing is paid now, so nothing is to be paid back.
    view = { stageInvoices: [stage({ creditedNetPence: "10000", creditedTaxPence: "2000", balancePence: "95280", creditPence: "0",
      credits: [credit] })], finalInvoice: null };
    let hold!: () => void;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const original = fetchMock.getMockImplementation()! as (...args: unknown[]) => Promise<unknown>;
    fetchMock.mockImplementationOnce(async (...args: unknown[]) => { await new Promise<void>(resolve => { hold = resolve; }); return original(...args); });
    (globalThis.window as EventTarget).dispatchEvent(new CustomEvent("invoice-changed", { detail: { jobId } })); tree = render();
    expect(html(tree)).not.toContain("more than this invoice now comes to");
    hold(); await tick(); await tick(); tree = render();
    expect(html(tree)).not.toContain("more than this invoice now comes to");
    expect(html(tree)).toContain("Credit note FA-1002");
  });

  it("Codex BC1/BA3 P2: no PDF link for a credit note with no copy, and no form for an invoice issued before copies were kept", async () => {
    view = { stageInvoices: [stage({ creditable: false, credits: [{ ...credit, paper: false }] })], finalInvoice: null };
    const tree = render(); await tick();
    const page = html(render());
    expect(page).toContain("Credit note FA-1002");
    expect(page).not.toContain("/pdf");
    expect(page).toContain("This invoice was issued before Complete Works kept a copy of it");
    expect(button(render(), STAGE_CREDIT_WORDS.open)).toBeUndefined();
    expect(stageCreditRefusal({ code: "STAGE_CREDIT_NO_COPY" }, "x")).toBe(STAGE_CREDIT_WORDS.noCopy);
    void tree;
  });

  it("a refusal says why in plain words and issues nothing", async () => {
    let tree = await openAndPreview();
    issueAnswers.push({ status: 409, body: { code: "STAGE_CREDIT_VAT_CHANGED" } });
    await press(tree, "Issue this credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.changed);
    expect(children(tree).some(node => node.props["data-testid"] === "pilot-stage-credit-preview")).toBe(false);
    expect(onChanged).toBe(0);
    expect(stageCreditRefusal({ code: "STAGE_CREDIT_AFTER_FINAL" }, "x")).toBe(STAGE_CREDIT_WORDS.afterFinal);
    expect(stageCreditRefusal({ code: "CREDIT_EXCEEDS_AVAILABLE_AMOUNT" }, "x")).toBe(STAGE_CREDIT_WORDS.tooMuch);
    expect(stageCreditRefusal({ code: "PILOT_INVOICE_DETAILS_MISSING", reason: "Add your business name." }, "x")).toBe("Add your business name.");
    expect(stageCreditRefusal(null, "x")).toBe("x");
  });

  it("nothing is sent until the amount and the reason are given", async () => {
    let tree = render(); await tick(); tree = render();
    await press(tree, STAGE_CREDIT_WORDS.open); tree = render();
    type(tree, "pilot-stage-credit-net", "0"); type(tree, "pilot-stage-credit-reason", "Wrong"); tree = render();
    await press(tree, "Preview the credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.amountNeeded);
    type(tree, "pilot-stage-credit-net", "10.00"); type(tree, "pilot-stage-credit-reason", "no"); tree = render();
    await press(tree, "Preview the credit note"); tree = render();
    expect(children(tree).find(node => node.props.role === "alert")?.props.children).toBe(STAGE_CREDIT_WORDS.reasonNeeded);
    expect(posts).toEqual([]);
  });

  it("after the final invoice, or once credited in full, there is no form", async () => {
    view = { stageInvoices: [stage()], finalInvoice: { id: "19000000-0000-4000-8000-0000000000ff" } };
    let tree = render(); await tick(); tree = render();
    expect(button(tree, STAGE_CREDIT_WORDS.open)).toBeUndefined();
    expect(children(tree).find(node => node.props["data-testid"] === "pilot-stage-credit-after-final")?.props.children).toBe(STAGE_CREDIT_WORDS.afterFinal);
    hooks.reset();
    view = { stageInvoices: [stage({ creditedNetPence: "89400", creditedTaxPence: "17880", balancePence: "0", creditPence: "5000",
      credits: [{ ...credit, netPence: "89400", taxPence: "17880", totalPence: "107280" }] })], finalInvoice: null };
    tree = render(); await tick(); tree = render();
    expect(button(tree, STAGE_CREDIT_WORDS.open)).toBeUndefined();
    expect(html(tree)).toContain(STAGE_CREDIT_WORDS.fullyCredited);
    expect(children(tree).find(node => node.props["data-testid"] === "pilot-stage-customer-credit")?.props.children)
      .toBe(STAGE_CREDIT_WORDS.overpaid("5000"));
  });

  it("a builder who isn't VAT-registered sees no VAT", async () => {
    view = { stageInvoices: [stage({ vatNumber: null, taxPence: "0", totalPence: "89400", balancePence: "89400" })], finalInvoice: null };
    let tree = render(); await tick(); tree = render();
    await press(tree, STAGE_CREDIT_WORDS.open); tree = render();
    const page = html(tree);
    expect(page).toContain(STAGE_CREDIT_WORDS.amount(false));
    expect(page).toContain("Left to credit on this invoice: £894.00<");
    expect(page).not.toContain("VAT");
  });
});
