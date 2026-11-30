import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExtraApprovals } from "./extra-approvals";

// Persistent hook slots exercise the rendered controls and handlers, as in customer/extra-approvals.
const hooks = vi.hoisted(() => ({
  cursor: 0, cells: [] as unknown[], effects: [] as (() => void)[],
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = initial;
    return [hooks.cells[index], (value: unknown) => {
      hooks.cells[index] = typeof value === "function" ? value(hooks.cells[index]) : value;
    }];
  },
  useCallback<T>(callback: T) { return callback; },
  useEffect(effect: () => void) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) { hooks.cells[index] = true; hooks.effects.push(effect); }
  },
}));
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
// These panels own separate fetching and do not participate in pricing.
vi.mock("./must-decide", () => ({ MustDecide: () => null }));
vi.mock("./duplicate-candidates", () => ({ DuplicateCandidates: () => null }));
vi.mock("../../northside/northside-practice", () => ({ NorthsidePractice: () => null }));
beforeEach(() => {
  hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
  vi.stubGlobal("React", React);
});
afterEach(() => vi.unstubAllGlobals());

type Node = React.ReactElement<{ children?: React.ReactNode; id?: string; disabled?: boolean; "data-testid"?: string; onClick?: () => void; onChange?: (event: { target: { value: string } }) => void }>;
function nodes(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement<Node["props"]>(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Node["props"]>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const render = () => { hooks.cursor = 0; return ExtraApprovals(); };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const rates = [
  { code: "FICTIONAL-A", description: "Fictional panel", unit: "panel", ratePence: 1000 },
  { code: "FICTIONAL-B", description: "Fictional fitting", unit: "fitting", ratePence: 1234 },
];
async function mount(state = "approved", role = "surveyor", availableRates = rates, refusal?: string) {
  const extra = { extraId: "fictional-extra", jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Extra fitting", note: "Practice only", state, outcome: state === "logged" ? null : state, quotedPence: state === "logged" ? null : 1000, netPence: state === "logged" ? null : 1000, requestId: state === "logged" ? null : "fictional-request", revisionHash: null, steps: [], nextStepIndex: null, nextStepRole: null, clientRequired: false, linkIssued: false, linkClosed: null, hasPhoto: false, residentConfirmed: false };
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      posts.push({ url, body: JSON.parse(options.body as string) as Record<string, unknown> });
      return { ok: !refusal, json: async () => refusal ? { code: refusal } : {} };
    }
    if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates: availableRates }) };
    return { ok: true, json: async () => ({ role, extras: [extra], rates: state === "logged" ? { "fictional-job": availableRates } : {} }) };
  }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  const button = () => nodes(render()).find(n => n.type === "button" && text(n) === (state === "logged" ? "Price this extra" : "Revise this extra"))!;
  const change = (field: "rate" | "qty", value: string) => {
    const id = `${state === "logged" ? "" : "revise-"}${field}-fictional-extra`;
    nodes(render()).find(n => n.props.id === id)!.props.onChange!({ target: { value } });
  };
  const preview = () => text(nodes(render()).find(n => n.props["data-testid"] === (state === "logged" ? "price-preview" : "revision-price-preview")));
  return { posts, button, change, preview };
}

it.each(["approved", "rejected"])("shows the measure and posts a surveyor's %s revision for the server to price", async state => {
  const form = await mount(state);
  form.change("rate", "FICTIONAL-B"); form.change("qty", "3");
  // Pricing contract v2: no amount is computed on screen; the database prices the rate code.
  expect(form.preview()).toBe("3 × £12.34 per fitting");
  expect(text(render())).not.toContain("£37.02");
  expect(text(render())).toContain("Revised measure sent for pricing");
  expect(text(render())).toContain("The server prices it from the rate card, beyond the order, with the tendered adjustment.");
  expect(form.button().props.disabled).toBe(false);
  form.button().props.onClick!(); await settle();
  expect(form.posts).toEqual([{ url: "/api/northside/extras/fictional-extra/revise", body: { version: "northside-command.v1", jobId: "fictional-job", commandId: expect.any(String), sorCode: "FICTIONAL-B", quantity: 3, requestId: "fictional-request" } }]);
  expect(text(render())).toContain("Price revised. A new approval request was created.");
});

for (const state of ["approved", "rejected", "logged"]) {
  it.each(["", "0", "-1", "1.5", "abc", "1001"])(`${state} quantity %j cannot submit or produce a fresh price`, async quantity => {
    const form = await mount(state);
    form.change("qty", quantity);
    expect(form.preview()).toBe("-");
    expect(form.button().props.disabled).toBe(true);
    // Invoke even a disabled control's handler to prove submission is guarded too.
    form.button().props.onClick!(); await settle();
    expect(form.posts).toEqual([]);
    expect(text(render())).not.toContain("Price revised.");
  });
  it(`${state} cannot submit without a matching rate`, async () => {
    const form = await mount(state, "surveyor", []);
    expect(form.preview()).toBe("-"); expect(form.button().props.disabled).toBe(true);
    form.button().props.onClick!(); await settle(); expect(form.posts).toEqual([]);
  });
}

it.each([["logged", "1"], ["logged", "1000"], ["approved", "1"], ["rejected", "1000"]])("retains valid %s pricing at quantity %s", async (state, quantity) => {
  const form = await mount(state);
  form.change("rate", "FICTIONAL-B"); form.change("qty", quantity);
  expect(form.preview()).toBe(`${quantity} × £12.34 per fitting`);
  expect(form.button().props.disabled).toBe(false);
  form.button().props.onClick!(); await settle();
  expect(form.posts[0]).toMatchObject({ url: `/api/northside/extras/fictional-extra/${state === "logged" ? "price" : "revise"}`, body: { sorCode: "FICTIONAL-B", quantity: Number(quantity) } });
});
it("keeps a revision refusal visible without reporting success", async () => {
  const form = await mount("approved", "surveyor", rates, "INVALID_TRANSITION");
  form.change("qty", "2"); form.button().props.onClick!(); await settle();
  expect(form.posts).toHaveLength(1);
  expect(text(render())).toContain("That step was refused (INVALID_TRANSITION).");
  expect(text(render())).not.toContain("Price revised.");
  expect(form.button().props.disabled).toBe(false);
});
it.each(["supervisor", "commercial_manager", "operative"])("keeps pricing and revision hidden from %s", async role => {
  for (const state of ["approved", "rejected", "logged"]) {
    hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
    await mount(state, role);
    expect(text(render())).not.toContain("Revise this extra");
    expect(text(render())).not.toContain("Price this extra");
    expect(nodes(render()).some(n => n.props["data-testid"] === "revision-price-preview")).toBe(false);
  }
});

// EP-CC-S2a: a draft belongs to the binding and order revision shown when it was begun. Saving another card reloads the list; if the order
// changed meanwhile, the first draft is not sent against the new revision.
it("does not send an entitlement draft against an order revision that arrived after it was begun", async () => {
  const card = (extraId: string, revision: string) => ({ extraId, jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Extra fitting", note: "Practice only", state: "awaiting_approval", outcome: null,
    quotedPence: 1000, netPence: 1000, requestId: `${extraId}-request`, revisionHash: null, steps: [], nextStepIndex: 0, nextStepRole: "supervisor", clientRequired: false, linkIssued: false, linkClosed: null,
    hasPhoto: false, residentConfirmed: false, bindingId: `${extraId}-binding`, workOrderRevisionId: revision, entitlement: null, decisionNumber: 0 });
  let revision = "order-revision-1";
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "POST") { posts.push({ url, body: JSON.parse(options.body as string) as Record<string, unknown> }); revision = "order-revision-2"; return { ok: true, json: async () => ({}) }; }
    return { ok: true, json: async () => ({ role: "surveyor", extras: [card("extra-a", revision), card("extra-b", revision)], rates: {} }) };
  }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  const fill = (id: string) => {
    for (const [field, value] of [["outcome", "additional"], ["reason", "not_on_order"], ["why", "Fictional: not on the order"]] as const)
      nodes(render()).find(n => n.props.id === `ent-${field}-${id}`)!.props.onChange!({ target: { value } });
  };
  const record = (id: string) => nodes(render()).filter(n => n.type === "button" && text(n) === "Record decision")[id === "extra-a" ? 0 : 1]!;
  fill("extra-a"); fill("extra-b");
  record("extra-b").props.onClick!(); await settle();
  expect(posts).toEqual([{ url: "/api/northside/extras/extra-b/entitlement", body: expect.objectContaining({ bindingId: "extra-b-binding", workOrderRevisionId: "order-revision-1" }) }]);
  // The list now shows order revision 2: extra A's draft was begun on revision 1, so it is held back with a notice.
  expect(nodes(render()).some(n => n.props["data-testid"] === "entitlement-changed")).toBe(true);
  expect(record("extra-a").props.disabled).toBe(true);
  record("extra-a").props.onClick!(); await settle();
  expect(posts).toHaveLength(1);
  // Starting again clears the draft; a fresh one is bound to revision 2.
  nodes(render()).find(n => n.type === "button" && text(n) === "Start again")!.props.onClick!();
  expect(nodes(render()).some(n => n.props["data-testid"] === "entitlement-changed")).toBe(false);
  fill("extra-a"); record("extra-a").props.onClick!(); await settle();
  expect(posts[1]).toMatchObject({ url: "/api/northside/extras/extra-a/entitlement", body: { bindingId: "extra-a-binding", workOrderRevisionId: "order-revision-2" } });
});

// A retry after an uncertain answer reuses the command (the server replays it); a definite refusal or an edit starts a new one.
it("retries an entitlement decision with the same command after an uncertain answer, and a new one after a refusal", async () => {
  const card = { extraId: "extra-a", jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Extra fitting", note: "Practice only", state: "awaiting_approval", outcome: null,
    quotedPence: 1000, netPence: 1000, requestId: "extra-a-request", revisionHash: null, steps: [], nextStepIndex: 0, nextStepRole: "supervisor", clientRequired: false, linkIssued: false, linkClosed: null,
    hasPhoto: false, residentConfirmed: false, bindingId: "extra-a-binding", workOrderRevisionId: "order-revision-1", entitlement: "included_in_rate", decisionNumber: 2 };
  const answers = [{ ok: false, status: 503, code: "DATABASE_UNAVAILABLE" }, { ok: false, status: 422, code: "INVALID_COMMAND" }, { ok: true, status: 201 }];
  const posts: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, options?: RequestInit) => {
    if (options?.method === "POST") { posts.push(JSON.parse(options.body as string) as Record<string, unknown>); const a = answers.shift()!; return { ok: a.ok, status: a.status, json: async () => a.ok ? {} : { code: a.code } }; }
    return { ok: true, json: async () => ({ role: "surveyor", extras: [card], rates: {} }) };
  }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  for (const [field, value] of [["outcome", "additional"], ["reason", "not_on_order"], ["why", "Fictional: not on the order"]] as const)
    nodes(render()).find(n => n.props.id === `ent-${field}-extra-a`)!.props.onChange!({ target: { value } });
  const record = () => nodes(render()).find(n => n.type === "button" && text(n) === "Record decision")!;
  record().props.onClick!(); await settle();
  record().props.onClick!(); await settle();
  record().props.onClick!(); await settle();
  expect(posts).toHaveLength(3);
  expect(posts[0]).toMatchObject({ expectedDecisionNumber: 2, bindingId: "extra-a-binding", workOrderRevisionId: "order-revision-1" });
  // The uncertain 503 is retried with the same command; after the definite 422 the next attempt is a new command.
  expect(posts[1]!.commandId).toBe(posts[0]!.commandId);
  expect(posts[2]!.commandId).not.toBe(posts[1]!.commandId);
  expect(text(render())).toContain("Decision recorded.");
});

// After an import adds the claimed work to the order, the surveyor sees the changed order lines and the order-revised notice beside the decision.
it("shows the current order lines and the order-revised notice when the order changed since the extra was priced", async () => {
  const card = (revision: number, lines: Array<{ code: string; quantity: string }>, changed: boolean) => ({ extraId: "extra-a", jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Clear gutters",
    note: "Practice only", state: "awaiting_approval", outcome: null, quotedPence: 700, netPence: 700, requestId: "extra-a-request", revisionHash: null, steps: [], nextStepIndex: 0, nextStepRole: "supervisor",
    clientRequired: false, linkIssued: false, linkClosed: null, hasPhoto: false, residentConfirmed: false, bindingId: "extra-a-binding", workOrderRevisionId: `order-revision-${revision}`, entitlement: null, decisionNumber: 0,
    orderRevision: revision, orderLines: lines, claim: { sorCode: "CLEAR-GUTTER", claimedQuantity: "2" }, orderChangedSincePrice: changed });
  const before = [{ code: "REPAIR-DOOR", quantity: "1" }];
  let shown = card(1, before, false);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/revise") ? { ok: true, json: async () => ({ rates: [] }) } : { ok: true, json: async () => ({ role: "surveyor", extras: [shown], rates: {} }) }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  expect(text(render())).toContain("CLEAR-GUTTER × 2");
  expect(nodes(render()).some(n => n.props["data-testid"] === "entitlement-order-revised")).toBe(false);
  // The import adds CLEAR-GUTTER × 2 to the order: on reload the line and the notice are visible before any decision is sent.
  shown = card(2, [...before, { code: "CLEAR-GUTTER", quantity: "2" }], true);
  hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  const lines = nodes(render()).find(n => n.props["data-testid"] === "entitlement-order-lines")!;
  expect(text(lines)).toContain("CLEAR-GUTTER × 2 (same code as the claim)");
  expect(text(render())).toContain("revision 2 now instructs");
  expect(nodes(render()).some(n => n.props["data-testid"] === "entitlement-order-revised")).toBe(true);
});

// A held pending price made against an older order can be corrected from the card (no rejection exists for a contract-rule step).
it("offers the surveyor a correction of a pending price made against an older order, sent against the pending request", async () => {
  const card = { extraId: "extra-a", jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Clear gutters", note: "Practice only", state: "awaiting_approval", outcome: null,
    quotedPence: 3500, netPence: 3500, requestId: "extra-a-request", revisionHash: null, steps: [{ index: 0, role: "contract_rule", done: false }], nextStepIndex: 0, nextStepRole: "contract_rule",
    clientRequired: false, linkIssued: false, linkClosed: null, hasPhoto: false, residentConfirmed: false, bindingId: "extra-a-binding", workOrderRevisionId: "order-revision-2", entitlement: "additional", decisionNumber: 1,
    orderRevision: 2, orderLines: [{ code: "REPAIR-DOOR", quantity: "1" }, { code: "CLEAR-GUTTER", quantity: "6" }], claim: { sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, orderChangedSincePrice: true };
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "POST") { posts.push({ url, body: JSON.parse(options.body as string) as Record<string, unknown> }); return { ok: true, json: async () => ({ netPence: 1400 }) }; }
    if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates: [{ code: "CLEAR-GUTTER", description: "Clear gutters", unit: "metre", ratePence: 350 }] }) };
    return { ok: true, json: async () => ({ role: "surveyor", extras: [card], rates: {} }) };
  }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  expect(nodes(render()).some(n => n.props["data-testid"] === "correct-price")).toBe(true);
  // The form starts from the claim the price was made on: its code and measured quantity.
  expect((nodes(render()).find(n => n.props.id === "revise-qty-extra-a")!.props as { value?: string }).value).toBe("10");
  // A fractional measure (10.5 m) is kept as text, never rounded.
  nodes(render()).find(n => n.props.id === "revise-qty-extra-a")!.props.onChange!({ target: { value: "10.5" } });
  const button = nodes(render()).find(n => n.type === "button" && text(n) === "Correct this price against the current order")!;
  expect(button.props.disabled).toBe(false);
  button.props.onClick!(); await settle();
  expect(posts).toEqual([{ url: "/api/northside/extras/extra-a/revise", body: expect.objectContaining({ sorCode: "CLEAR-GUTTER", quantity: "10.5", requestId: "extra-a-request", workOrderRevisionId: "order-revision-2" }) }]);
  // Without an order change (or for a free-text price) the pending card offers no correction.
  expect(await correctableShownAsync({ ...card, orderChangedSincePrice: false })).toBe(false);
  expect(await correctableShownAsync({ ...card, claim: { sorCode: null, claimedQuantity: null } })).toBe(false);
});
async function correctableShownAsync(extra: Record<string, unknown>) {
  hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/revise") ? { ok: true, json: async () => ({ rates: [{ code: "CLEAR-GUTTER", description: "Clear gutters", unit: "metre", ratePence: 350 }] }) }
    : { ok: true, json: async () => ({ role: "surveyor", extras: [extra], rates: { "fictional-job": [{ code: "CLEAR-GUTTER", description: "Clear gutters", unit: "metre", ratePence: 350 }] } }) }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
  return nodes(render()).some(n => n.props["data-testid"] === "correct-price");
}
