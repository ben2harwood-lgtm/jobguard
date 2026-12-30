import * as React from "react";
import { PilotStageCreditNotes } from "./pilot-stage-credit-notes";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNANSWERED, V2InvoiceIssue, V2_ISSUED_NUMBER_PENDING, answered, prefillBinding } from "./v2-invoice-issue";

// C13: the V2 issue panel's VAT answers start unanswered, and "issued" comes from the saved invoice history.
vi.mock("@jobguard/api/customer-invoice-contracts", () => import("../../../api/src/customer-invoice.contracts.js"));
vi.mock("./customer-payment-status", () => ({ notifyInvoiceChanged: vi.fn(), INVOICE_CHANGED_EVENT: "invoice-changed" }));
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

const jobId = "18000000-0000-4000-8000-000000000001";
const locked = { id: "18000000-0000-4000-8000-000000000002", sourceHash: "a".repeat(64) };
const invoice = { id: "18000000-0000-4000-8000-000000000004", number: "INV-7", issuedOn: "2026-12-22", recipient: "practice-customer@example.invalid",
  pdfSha256: "b".repeat(64), finalAccountRevisionId: locked.id, sourceHash: locked.sourceHash, netPence: 81055, taxPence: 16211, totalPence: 97266,
  balancePence: 97266, customerCreditPence: 0, delivery: "simulated_delivery" };
const history = (invoices: unknown[]) => ({ version: 1, environment: "synthetic_demo", jobId, invoices });
const registration = { revision: 1, registered: true, vatNumber: "GB123456789" };
const run = { prefix: "INV", nextNumber: 7, highestIssued: 6, revision: 1 };
type Element = React.ReactElement<Record<string, unknown>>;
function children(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(children);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...children(node.props.children as React.ReactNode)];
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function render() {
  hooks.render();
  // V2InvoiceIssue is a keyed wrapper (outside review): render the panel inside it.
  let tree: React.ReactNode = V2InvoiceIssue({ jobId, locked, blocked: false });
  while (React.isValidElement(tree) && typeof tree.type === "function") tree = (tree.type as (props: unknown) => React.ReactNode)(tree.props);
  hooks.effects(); return tree;
}
/** A server that answers the three reads, with the saved invoices read from `saved` each time, and records POSTs. */
function server(saved: { invoices: unknown[] }, onPost?: (body: unknown, path: string) => void,
  firm: { registration: unknown } = { registration }) {
  return vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method === "POST") { onPost?.(JSON.parse(String(init.body)), input); return { ok: true, status: 200, json: async () => ({}) }; }
    if (input.includes("vat-registration")) return { ok: true, status: 200, json: async () => ({ ...firm }) };
    if (input.includes("invoice-number-run")) return { ok: true, status: 200, json: async () => ({ run }) };
    if (input.endsWith("/customer-invoices")) return { ok: true, status: 200, json: async () => history(saved.invoices) };
    throw new Error(`unexpected ${input}`);
  });
}
const issueButton = (tree: React.ReactNode) => children(tree).find(node => node.type === "button" && node.props.children === "Issue final invoice");
const selects = (tree: React.ReactNode) => children(tree).filter(node => node.type === "select");
const choose = (select: Element, value: string) => (select.props.onChange as (event: unknown) => void)({ target: { value } });

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("crypto", { randomUUID: () => "18000000-0000-4000-8000-0000000000ff" });
});
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

describe("C13 P2-3: the VAT answers start unanswered", () => {
  it("has no pre-filled answer, and answered() is null until every one is given", () => {
    expect(UNANSWERED).toEqual({ customer: null, property: null, energySavingInstall: null, retentionHeld: null });
    expect(answered(UNANSWERED)).toBeNull();
    expect(answered({ customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: null })).toBeNull();
    expect(answered({ customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false }))
      .toEqual({ customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false });
  });

  it("shows four unanswered questions and keeps Issue off until the last one is answered; then sends exactly those answers", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", server({ invoices: [] }, body => posts.push(body)));
    render(); await tick();
    let tree = render();
    expect(selects(tree).map(node => node.props.value)).toEqual(["", "", "", ""]);
    expect(issueButton(tree)!.props.disabled).toBe(true);
    expect(renderToStaticMarkup(tree as React.ReactElement)).toContain("Answer every question above to issue.");
    const values = ["private", "existing_home", "no", "no"];
    for (const [index, value] of values.entries()) {
      expect(issueButton(render())!.props.disabled).toBe(true);
      choose(selects(render())[index]!, value);
    }
    tree = render();
    expect(selects(tree).map(node => node.props.value)).toEqual(values);
    expect(issueButton(tree)!.props.disabled).toBe(false);
    // Choosing "Choose an answer" again takes the answer back.
    choose(selects(render())[2]!, "");
    expect(issueButton(render())!.props.disabled).toBe(true);
    choose(selects(render())[2]!, "yes");
    const form = children(render()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ checklist: { vatNumberShown: "GB123456789", customer: "private", property: "existing_home",
      energySavingInstall: true, retentionHeld: false } });
  });
});

describe("C13 P2-7: issued comes from the saved invoice history", () => {
  it("shows Issued and the saved number on first load (a reload), with no Issue form", async () => {
    vi.stubGlobal("fetch", server({ invoices: [invoice] }));
    render(); await tick();
    const tree = render();
    const status = children(tree).find(node => node.props["data-testid"] === "v2-invoice-issued")!;
    expect(renderToStaticMarkup(status)).toContain("INV-7");
    expect(renderToStaticMarkup(status)).toContain("Issued.");
    expect(issueButton(tree)).toBeUndefined();
  });

  it("after an issue it shows the number the server saved, read back from the history, not a local flag", async () => {
    const saved = { invoices: [] as unknown[] };
    const fetch = server(saved, () => { saved.invoices = [{ ...invoice, number: "INV-8" }]; });
    vi.stubGlobal("fetch", fetch);
    render(); await tick();
    for (const [index, value] of ["private", "existing_home", "no", "no"].entries()) choose(selects(render())[index]!, value);
    const form = children(render()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick(); await tick();
    const markup = renderToStaticMarkup(render() as React.ReactElement);
    expect(markup).toContain("INV-8");
    expect(fetch.mock.calls.filter(call => String(call[0]).endsWith("/customer-invoices")).length).toBeGreaterThanOrEqual(2);
  });

  it("a saved invoice issued in another window shows once the invoice-changed event arrives", async () => {
    const saved = { invoices: [] as unknown[] };
    vi.stubGlobal("fetch", server(saved));
    render(); await tick();
    expect(issueButton(render())).toBeDefined();
    saved.invoices = [invoice];
    window.dispatchEvent(new CustomEvent("invoice-changed", { detail: { jobId } })); await tick();
    expect(renderToStaticMarkup(render() as React.ReactElement)).toContain("INV-7");
  });

  it("a history that can't be read shows the retry, never an Issue button", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => input.endsWith("/customer-invoices")
      ? { ok: false, status: 503, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => (input.includes("vat-registration") ? { registration } : { run }) }));
    render(); await tick();
    const tree = render();
    expect(issueButton(tree)).toBeUndefined();
    expect(renderToStaticMarkup(tree as React.ReactElement)).toContain("Try again");
  });
});

describe("CW-11b: a builder who isn't VAT-registered can issue a final invoice", () => {
  const button = (tree: React.ReactNode, text: string) => children(tree).find(node => node.type === "button" && node.props.children === text);
  it("asks once whether the builder is VAT-registered, and saves No as not registered with no number", async () => {
    const firm = { registration: null as unknown };
    const posts: { body: unknown; path: string }[] = [];
    vi.stubGlobal("fetch", server({ invoices: [] }, (body, path) => {
      posts.push({ body, path }); firm.registration = { revision: 1, registered: false, vatNumber: null };
    }, firm));
    render(); await tick();
    const markup = renderToStaticMarkup(render() as React.ReactElement);
    expect(markup).toContain("Are you VAT-registered?");
    expect(markup).not.toContain("can&#x27;t issue");
    (button(render(), "No, I'm not VAT-registered")!.props.onClick as () => void)(); await tick(); await tick();
    expect(posts).toEqual([{ path: "/api/v2-backend/firm/vat-registration", body: expect.objectContaining({ version: "v2-vat-registration.v1",
      expectedRevision: 0, registered: false, vatNumber: null }) }]);
    const after = renderToStaticMarkup(render() as React.ReactElement);
    expect(after).toContain("not VAT-registered, so this invoice shows no VAT");
    expect(after).not.toContain("Are you VAT-registered?");
  });

  it("Yes opens the VAT number form, as before", async () => {
    vi.stubGlobal("fetch", server({ invoices: [] }, undefined, { registration: null }));
    render(); await tick();
    (button(render(), "Yes, add my VAT number")!.props.onClick as () => void)();
    const markup = renderToStaticMarkup(render() as React.ReactElement);
    expect(markup).toContain("Your VAT number");
    expect(markup).toContain("Save VAT number");
  });

  it("issues with no VAT number shown, still asking every answer first", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", server({ invoices: [] }, body => posts.push(body), { registration: { revision: 1, registered: false, vatNumber: null } }));
    render(); await tick();
    expect(issueButton(render())!.props.disabled).toBe(true);
    for (const [index, value] of ["private", "existing_home", "no", "no"].entries()) choose(selects(render())[index]!, value);
    expect(issueButton(render())!.props.disabled).toBe(false);
    const form = children(render()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ version: "v2-final-invoice.issue.v1", checklist: { vatNumberShown: "", retentionHeld: false } });
  });

  it("a registered builder's screen is unchanged: their number, and no registration question", async () => {
    vi.stubGlobal("fetch", server({ invoices: [] }));
    render(); await tick();
    const markup = renderToStaticMarkup(render() as React.ReactElement);
    expect(markup).toContain("GB123456789");
    expect(markup).not.toContain("Are you VAT-registered?");
    expect(markup).not.toContain("shows no VAT");
  });
});

describe("C13 outside review V9: an accepted issue never leaves the builder at a dead form", () => {
  it("when the history read after the issue doesn't show the invoice yet, the form goes and Check again finds the number", async () => {
    const saved: { invoices: unknown[] } = { invoices: [] }, posts: unknown[] = [];
    vi.stubGlobal("fetch", server(saved, body => posts.push(body)));
    render(); await tick();
    for (const [index, value] of ["private", "existing_home", "no", "no"].entries()) choose(selects(render())[index]!, value);
    const form = children(render()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick(); await tick();
    expect(posts).toHaveLength(1);
    let tree = render();
    expect(issueButton(tree)).toBeUndefined();
    expect(children(tree).some(node => node.type === "form")).toBe(false);
    expect(children(tree).find(node => node.props["data-testid"] === "v2-invoice-confirming")).toBeDefined();
    expect(children(tree).some(node => node.props.children === V2_ISSUED_NUMBER_PENDING)).toBe(true);
    saved.invoices = [invoice];
    const check = children(tree).find(node => node.type === "button" && node.props.children === "Check again")!;
    (check.props.onClick as () => void)(); await tick(); await tick();
    tree = render();
    expect(renderToStaticMarkup(tree as React.ReactElement)).toContain("Invoice number <strong>INV-7</strong>");
    expect(posts).toHaveLength(1);
  });
});

describe("C13 outside review V9, for a deposit or stage draft: an accepted issue never leaves a dead form", () => {
  it("when the stage invoices read after the issue doesn't show it yet, the form goes and Check again finds the number", async () => {
    const stage = { quoteRevisionId: "18000000-0000-4000-8000-000000000009", stageIndex: 0, draftNo: 1, label: "Deposit", deposit: true };
    const rows: unknown[] = [], posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return { ok: true, status: 200, json: async () => ({}) }; }
      if (input.includes("vat-registration")) return { ok: true, status: 200, json: async () => ({ registration: { revision: 1, registered: false, vatNumber: null }, pilot: true }) };
      if (input.includes("invoice-number-run")) return { ok: true, status: 200, json: async () => ({ run }) };
      if (input.endsWith("/stage-invoices")) return { ok: true, status: 200, json: async () => ({ stageInvoices: rows }) };
      throw new Error(`unexpected ${input}`);
    }));
    const draw = () => {
      hooks.render();
      let tree: React.ReactNode = V2InvoiceIssue({ jobId, locked: null, blocked: false, stage });
      while (React.isValidElement(tree) && typeof tree.type === "function") tree = (tree.type as (props: unknown) => React.ReactNode)(tree.props);
      hooks.effects(); return tree;
    };
    draw(); await tick();
    for (const [index, value] of ["private", "existing_home", "no", "no"].entries()) choose(selects(draw())[index]!, value);
    const form = children(draw()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick(); await tick();
    expect(posts).toHaveLength(1);
    let tree = draw();
    expect(children(tree).some(node => node.type === "form")).toBe(false);
    expect(children(tree).some(node => node.props.children === V2_ISSUED_NUMBER_PENDING)).toBe(true);
    rows.push({ id: "18000000-0000-4000-8000-00000000000a", number: "INV-7", ...stage });
    const check = children(tree).find(node => node.type === "button" && node.props.children === "Check again")!;
    (check.props.onClick as () => void)(); await tick(); await tick();
    tree = draw();
    expect(children(tree).find(node => node.props["data-testid"] === "v2-invoice-issued")).toBeDefined();
    // G1 walk fault 9 / CREDIT-NOTE B: an issued deposit offers its credit notes, for that exact invoice.
    expect(children(tree).filter(node => node.type === PilotStageCreditNotes).map(node => node.props.stageInvoiceId))
      .toEqual(["18000000-0000-4000-8000-00000000000a"]);
    expect(children(tree).some(node => node.props["data-testid"] === "v2-stage-no-credit")).toBe(false);
    expect(posts).toHaveLength(1);
  });
});

// G1 walk fault 9 (28 Dec): the final invoice asked the six VAT questions again after the deposit had answered them.
describe("G1 fault 9: the next invoice on a job starts from the last issued invoice's answers", () => {
  const last = { customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false, registered: true, invoiceNumber: "FA-1001" };
  it("fills in the deposit's answers, says where they came from, and sends them unless changed", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", server({ invoices: [] }, body => posts.push(body), { registration, lastAnswers: last } as never));
    render(); await tick();
    let tree = render();
    expect(selects(tree).map(node => node.props.value)).toEqual(["private", "existing_home", "no", "no"]);
    expect(renderToStaticMarkup(tree as React.ReactElement)).toContain("These answers are from invoice FA-1001. Change any that&#x27;s different for this invoice.");
    expect(issueButton(tree)!.props.disabled).toBe(false);
    // Each stays the builder's to change.
    choose(selects(render())[3]!, "yes");
    tree = render();
    expect(selects(tree).map(node => node.props.value)).toEqual(["private", "existing_home", "no", "yes"]);
    const form = children(tree).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick();
    expect(posts[0]).toMatchObject({ checklist: { customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: true } });
  });
  it("asks the job's own reads with its id", async () => {
    const fetch = server({ invoices: [] }, undefined, { registration, lastAnswers: last } as never);
    vi.stubGlobal("fetch", fetch);
    render(); await tick();
    expect(fetch.mock.calls.map(([input]) => input)).toContain(`/api/v2-backend/firm/vat-registration?jobId=${jobId}`);
  });
  it("fills in a not-registered builder's answers from their last invoice, also issued without VAT (review P3)", async () => {
    const notRegistered = { revision: 1, registered: false, vatNumber: null };
    vi.stubGlobal("fetch", server({ invoices: [] }, undefined, { registration: notRegistered, lastAnswers: { ...last, registered: false } } as never));
    render(); await tick();
    expect(selects(render()).map(node => node.props.value)).toEqual(["private", "existing_home", "no", "no"]);
  });
  it("clears carried answers when the VAT mode changes in the open panel, and doesn't name the old invoice (Codex Z10 P1)", async () => {
    const firm = { registration: { revision: 1, registered: false, vatNumber: null } as unknown, lastAnswers: { ...last, registered: false } };
    vi.stubGlobal("fetch", server({ invoices: [] }, undefined, firm as never));
    render(); await tick();
    expect(selects(render()).map(node => node.props.value)).toEqual(["private", "existing_home", "no", "no"]);
    // "I'm VAT-registered now": the registration is saved and the panel reads again in the same mount.
    firm.registration = { revision: 2, registered: true, vatNumber: "GB123456789" };
    (globalThis.window as EventTarget).dispatchEvent(Object.assign(new Event("invoice-changed"), { detail: { jobId } }));
    await tick();
    const tree = render();
    expect(selects(tree).map(node => node.props.value)).toEqual(["", "", "", ""]);
    const html = renderToStaticMarkup(tree as React.ReactElement);
    expect(html).not.toContain("FA-1001");
    expect(html).toContain("Nothing is chosen for you.");
    expect(issueButton(tree)!.props.disabled).toBe(true);
  });
  it("ties carried answers to the job, the invoice being issued and the VAT mode", () => {
    const keys = [prefillBinding(jobId, "final", true), prefillBinding(jobId, "final", false), prefillBinding(jobId, "final", undefined),
      prefillBinding(jobId, "stage:r/0/1", true), prefillBinding(jobId, "extra:x/h", true), prefillBinding("other-job", "final", true)];
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("fills in nothing when the last invoice was in the other VAT mode, or there is none", async () => {
    for (const firm of [{ registration, lastAnswers: { ...last, registered: false } }, { registration }]) {
      hooks.reset();
      vi.stubGlobal("fetch", server({ invoices: [] }, undefined, firm as never));
      render(); await tick();
      const tree = render();
      expect(selects(tree).map(node => node.props.value)).toEqual(["", "", "", ""]);
      expect(renderToStaticMarkup(tree as React.ReactElement)).toContain("Nothing is chosen for you.");
    }
  });
});

describe("Codex BA21: the stage card is told an accepted issue at once, and always gets an answer", () => {
  const stage = { quoteRevisionId: "18000000-0000-4000-8000-000000000009", stageIndex: 1, draftNo: 2, label: "Stage 1", deposit: false };
  const mount = (answer: (input: string, init?: RequestInit) => unknown) => {
    const told: (boolean | null)[] = [], posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return answer(input, init);
    }));
    const draw = () => {
      hooks.render();
      let tree: React.ReactNode = V2InvoiceIssue({ jobId, locked: null, blocked: false, stage, onStageIssued: (issued: boolean | null) => { told.push(issued); } });
      while (React.isValidElement(tree) && typeof tree.type === "function") tree = (tree.type as (props: unknown) => React.ReactNode)(tree.props);
      hooks.effects(); return tree;
    };
    return { told, posts, draw };
  };
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const pilotRegistration = ok({ registration: { revision: 1, registered: false, vatNumber: null }, pilot: true });

  it("an accepted issue is reported issued before the stage invoices read catches up, and a stale read never takes it back", async () => {
    const { told, posts, draw } = mount((input, init) => {
      if (init?.method === "POST") return ok({});
      if (input.includes("vat-registration")) return pilotRegistration;
      if (input.includes("invoice-number-run")) return ok({ run });
      if (input.endsWith("/stage-invoices")) return ok({ stageInvoices: [] });
      throw new Error(`unexpected ${input}`);
    });
    draw(); await tick();
    expect(told).toEqual([false]);
    for (const [index, value] of ["private", "existing_home", "no", "no"].entries()) choose(selects(draw())[index]!, value);
    const form = children(draw()).find(node => node.type === "form")!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault() {} }); await tick(); await tick();
    expect(posts).toHaveLength(1);
    draw();
    // Told issued on acceptance; the read that still shows no invoice says issued too, never "not issued".
    expect(told.slice(1).length).toBeGreaterThan(0);
    expect(told.slice(1).every(Boolean)).toBe(true);
  });

  const failed = { ok: false, status: 503, json: async () => ({}) };
  for (const [name, registrationCase, runCaseGiven] of [
    ["a sign-in that isn't the builder's (403)", "forbidden", "ok"],
    ["a registration read that fails (503)", "failed", "ok"],
    ["a number-run read that fails in the pilot", "pilot", "failed"],
    ["a stage invoices read that fails", "pilot", "ok"],
  ] as const) {
    it(`${name} tells the card it couldn't check (never "not issued"), and Try again reads it`, async () => {
      let registration: unknown = registrationCase === "pilot" ? pilotRegistration : registrationCase === "failed" ? failed
        : { ok: false, status: 403, json: async () => ({}) };
      let runCase: string = runCaseGiven;
      let stageRows: unknown = failed;
      const { told, draw } = mount(input => {
        if (input.includes("vat-registration")) return registration;
        if (input.includes("invoice-number-run")) return runCase === "ok" ? ok({ run }) : failed;
        if (input.endsWith("/stage-invoices")) return stageRows;
        throw new Error(`unexpected ${input}`);
      });
      draw(); await tick(); await tick();
      expect(told).toEqual([null]);
      if (registrationCase === "forbidden") return;
      // Codex BK4: a retry that reads the invoices settles it.
      registration = pilotRegistration; runCase = "ok"; stageRows = { ok: true, status: 200, json: async () => ({ stageInvoices: [] }) };
      const retry = children(draw()).find(node => node.type === "button" && node.props.children === "Try again")!;
      (retry.props.onClick as () => void)(); await tick(); await tick();
      expect(told).toEqual([null, false]);
    });
  }

  it("outside the pilot a stage panel shows nothing and answers the card even when the number run can't be read", async () => {
    const { told, draw } = mount(input => {
      if (input.includes("vat-registration")) return ok({ registration: { revision: 1, registered: true, vatNumber: "GB123456789" }, pilot: false });
      if (input.includes("invoice-number-run")) return { ok: false, status: 503, json: async () => ({}) };
      throw new Error(`unexpected ${input}`);
    });
    draw(); await tick(); await tick();
    expect(told).toEqual([false]);
    expect(children(draw()).some(node => node.type === "form")).toBe(false);
  });
});
