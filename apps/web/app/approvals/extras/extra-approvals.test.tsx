import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtraApprovals } from "./extra-approvals";
import { RequestEvidence } from "./request-evidence";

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
vi.mock("./request-evidence", () => ({ RequestEvidence: () => null }));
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
// #1289 LATER: the evidence read needs job cover (xa_covers surveyor/supervisor/commercial_manager); every other role is refused, so it gets no evidence button.
it.each([["surveyor", true], ["supervisor", true], ["commercial_manager", true], ["finance", false], ["owner", false], ["admin", false], ["operative", false], ["client_approver", false], ["read_only", false]])("offers the request evidence panel to %s: %s", async (role, shown) => {
  await mount("approved", role as string);
  expect(nodes(render()).some(n => n.type === RequestEvidence)).toBe(shown);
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
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ role: "surveyor", extras: [shown], rates: {} }) })));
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

// #1158: a held price (one that no longer matches the current order) is corrected in place against the order on screen.
describe("correcting a held price", () => {
  const held = (outcome: "rejected" | null, extra: Record<string, unknown> = {}) => ({ extraId: "extra-a", jobId: "fictional-job", orderReference: "FICTIONAL-169", description: "Clear gutters", note: "Practice only",
    state: outcome ? "rejected" : "awaiting_approval", outcome, quotedPence: 700, netPence: 700, requestId: "extra-a-request", revisionHash: null, steps: [], nextStepIndex: outcome ? null : 0, nextStepRole: outcome ? null : "supervisor",
    clientRequired: false, linkIssued: false, linkClosed: null, hasPhoto: false, residentConfirmed: false, bindingId: "extra-a-binding", workOrderRevisionId: "order-revision-2", entitlement: null, decisionNumber: 0,
    orderRevision: 2, orderLines: [{ code: "FICTIONAL-B", quantity: "1" }], claim: { sorCode: "FICTIONAL-B", claimedQuantity: "2" }, orderChangedSincePrice: true, needsReprice: true, ...extra });
  async function open(card: ReturnType<typeof held> | (() => ReturnType<typeof held>), role = "surveyor", answers: Array<{ ok: boolean; status: number; code?: string }> = []) {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "POST") { posts.push({ url, body: JSON.parse(options.body as string) as Record<string, unknown> }); const a = answers.shift() ?? { ok: true, status: 201 }; return { ok: a.ok, status: a.status, json: async () => a.ok ? {} : { code: a.code } }; }
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      return { ok: true, json: async () => ({ role, extras: [typeof card === "function" ? card() : card], rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    const button = () => nodes(render()).find(n => n.type === "button" && text(n) === "Correct the price");
    const change = (id: string, value: string) => nodes(render()).find(n => n.props.id === `${id}-extra-a`)!.props.onChange!({ target: { value } });
    return { posts, button, change };
  }
  it("a pending held price starts from the claimed code, needs a fresh quantity and a reason, and sends the request and order revision on screen", async () => {
    const f = await open(held(null));
    // Desktop review P1: the quantity is never copied from the earlier claim, whose unit may have changed.
    expect(nodes(render()).find(n => n.props.id === "correct-rate-extra-a")!.props).toMatchObject({ value: "FICTIONAL-B" });
    expect(nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props).toMatchObject({ value: "" });
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-earlier-claim"))).toContain("FICTIONAL-B × 2");
    expect(f.button()!.props.disabled).toBe(true);
    f.change("correct-qty", "2");
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-price-preview"))).toBe("2 × £12.34 per fitting");
    expect(text(render())).toContain("The request waiting for approval is replaced");
    expect(f.button()!.props.disabled).toBe(true);
    f.button()!.props.onClick!(); await settle(); expect(f.posts).toEqual([]);
    f.change("correct-reason", "quantity_corrected");
    f.button()!.props.onClick!(); await settle();
    expect(f.posts).toEqual([{ url: "/api/northside/extras/extra-a/correct", body: { version: "northside-command.v1", jobId: "fictional-job", commandId: expect.any(String),
      sorCode: "FICTIONAL-B", quantityText: "2", requestId: "extra-a-request", workOrderRevisionId: "order-revision-2", reason: "quantity_corrected" } }]);
    expect(text(render())).toContain("Price corrected against the current order.");
  });
  it("a rejected held price answers the rejection, shows the current order, and the dead-end revise control is not offered", async () => {
    const f = await open(held("rejected"));
    expect(text(render())).not.toContain("Revise this extra");
    expect(text(render())).not.toContain("The request waiting for approval is replaced");
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-order"))).toContain("FICTIONAL-B × 1");
    // One click on the preset reason cannot send the old quantity in a possibly new unit.
    expect(f.button()!.props.disabled).toBe(true);
    f.change("correct-qty", "2");
    f.button()!.props.onClick!(); await settle();
    expect(f.posts[0]).toMatchObject({ url: "/api/northside/extras/extra-a/correct", body: { reason: "response_to_rejection", requestId: "extra-a-request" } });
  });
  it("is not offered when the price still matches the order, nor to other roles", async () => {
    expect((await open(held(null, { needsReprice: false }))).button()).toBeUndefined();
    for (const role of ["supervisor", "commercial_manager", "operative"]) {
      hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
      expect((await open(held(null), role)).button()).toBeUndefined();
    }
  });
  it("corrects a decimal claim as decimal text, without rounding (pre-review P1-1)", async () => {
    const f = await open(held("rejected", { claim: { sorCode: "FICTIONAL-B", claimedQuantity: "10.5" } }));
    f.change("correct-qty", "10.5");
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-price-preview"))).toBe("10.5 × £12.34 per fitting");
    for (const bad of ["0", "0.0", "1.1234567", "-1", "abc", ""]) { f.change("correct-qty", bad); expect(f.button()!.props.disabled).toBe(true); }
    f.change("correct-qty", "10.5");
    f.button()!.props.onClick!(); await settle();
    expect(f.posts[0]!.body).toMatchObject({ quantityText: "10.5" });
    expect(f.posts[0]!.body).not.toHaveProperty("quantity");
  });
  it("a STALE answer reloads the list, holds the draft with a notice, and Start again binds a fresh draft to the new revision (pre-review P1-2, P2-1)", async () => {
    let revision = "order-revision-2";
    const f = await open(() => held("rejected", { workOrderRevisionId: revision }), "surveyor", [{ ok: false, status: 409, code: "STALE_REVISION" }]);
    f.change("correct-qty", "3");
    revision = "order-revision-3";
    f.button()!.props.onClick!(); await settle();
    expect(f.posts[0]!.body).toMatchObject({ workOrderRevisionId: "order-revision-2" });
    expect(nodes(render()).some(n => n.props["data-testid"] === "correct-changed")).toBe(true);
    expect(f.button()!.props.disabled).toBe(true);
    f.button()!.props.onClick!(); await settle(); expect(f.posts).toHaveLength(1);
    nodes(render()).find(n => n.type === "button" && text(n) === "Start again" && nodes(render()).some(m => m.props["data-testid"] === "correct-changed"))!.props.onClick!();
    expect(nodes(render()).some(n => n.props["data-testid"] === "correct-changed")).toBe(false);
    f.change("correct-qty", "4");
    f.button()!.props.onClick!(); await settle();
    expect(f.posts[1]!.body).toMatchObject({ workOrderRevisionId: "order-revision-3", quantityText: "4" });
  });
  it("starts with no rate item chosen when the claimed code is not on the rate list (pre-review P2-3)", async () => {
    const f = await open(held("rejected", { claim: { sorCode: "NOT-LISTED", claimedQuantity: "2" } }));
    expect(nodes(render()).find(n => n.props.id === "correct-rate-extra-a")!.props).toMatchObject({ value: "" });
    expect(f.button()!.props.disabled).toBe(true);
    f.change("correct-rate", "FICTIONAL-A"); f.change("correct-qty", "1");
    expect(f.button()!.props.disabled).toBe(false);
  });
  it("changing the rate item clears the quantity, so a measure in one unit is never sent in another (desktop review round 2 P1)", async () => {
    const f = await open(held("rejected"));
    f.change("correct-qty", "3");
    expect(f.button()!.props.disabled).toBe(false);
    f.change("correct-rate", "FICTIONAL-A");
    expect(nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props).toMatchObject({ value: "" });
    expect(f.button()!.props.disabled).toBe(true);
    f.button()!.props.onClick!(); await settle(); expect(f.posts).toEqual([]);
    f.change("correct-qty", "1");
    f.button()!.props.onClick!(); await settle();
    expect(f.posts[0]!.body).toMatchObject({ sorCode: "FICTIONAL-A", quantityText: "1" });
  });
  it("an exported extra with an approved outcome offers no revision (desktop review round 2)", async () => {
    const f = await open(held(null, { state: "exported", outcome: "approved", needsReprice: false }));
    expect(f.button()).toBeUndefined();
    expect(text(render())).not.toContain("Revise this extra");
  });
  it("a pending hold's order notice points to the correction instead of withdrawal (desktop review round 2)", async () => {
    await open(held(null));
    const notice = text(nodes(render()).find(n => n.props["data-testid"] === "entitlement-order-revised"));
    expect(notice).toContain("use Correct the price below");
    expect(notice).not.toContain("withdraw it");
  });
  it("a successful correction reloads the replacement request, and the correction control goes away (desktop review round 2)", async () => {
    let after = false;
    const f = await open(() => after ? held(null, { requestId: "extra-a-request-2", netPence: 900, needsReprice: false, orderChangedSincePrice: false }) : held(null));
    f.change("correct-qty", "2"); f.change("correct-reason", "quantity_corrected");
    after = true;
    f.button()!.props.onClick!(); await settle();
    expect(f.posts).toHaveLength(1);
    expect(f.button()).toBeUndefined();
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "extra-amount"))).toBe("£9.00");
    expect(text(render())).toContain("Price corrected against the current order.");
  });
  it("says which order lines the measure is for: the one bound line, every line with the code, or none (desktop review round 3 P1)", async () => {
    const lines = [{ code: "FICTIONAL-B", quantity: "3" }, { code: "FICTIONAL-A", quantity: "1" }, { code: "FICTIONAL-B", quantity: "4" }];
    const basis = () => text(nodes(render()).find(n => n.props["data-testid"] === "correct-measure-basis"));
    const f = await open(held("rejected", { orderLines: lines, measuredLine: { code: "FICTIONAL-B", quantity: "3", reference: "L1", position: 0 } }));
    expect(basis()).toContain("Measured on order line L1 only, which instructs 3. Enter what you measured for that line, not the job total.");
    f.change("correct-rate", "FICTIONAL-A");
    expect(basis()).toContain("Measured across every order line with FICTIONAL-A (1 instructed)");
    hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
    await open(held("rejected", { orderLines: lines, measuredLine: null }));
    expect(basis()).toContain("Measured across every order line with FICTIONAL-B (3 + 4 instructed). Enter the total you measured for all of them.");
    hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
    await open(held("rejected", { orderLines: [{ code: "FICTIONAL-A", quantity: "1" }], measuredLine: null }));
    expect(basis()).toContain("FICTIONAL-B is not on the order: the whole quantity you enter is used for pricing.");
  });
  it("a committed correction stays confirmed and its form hidden when the reload after it fails (desktop review round 3)", async () => {
    let fail = false;
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "POST") { posts.push(url); fail = true; return { ok: true, status: 201, json: async () => ({}) }; }
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      if (fail) return { ok: false, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: [held("rejected")], rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props.onChange!({ target: { value: "2" } });
    nodes(render()).find(n => n.type === "button" && text(n) === "Correct the price")!.props.onClick!(); await settle();
    expect(posts).toHaveLength(1);
    expect(text(render())).toContain("Price corrected against the current order.");
    expect(nodes(render()).some(n => n.type === "button" && (text(n) === "Correct the price" || text(n) === "Revise this extra"))).toBe(false);
  });
  it("a committed correction of a pending request whose reload fails offers no action on the superseded card, only Refresh (desktop review round 4 P1)", async () => {
    let fail = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "POST") { fail = true; posted = true; return { ok: true, status: 201, json: async () => ({}) }; }
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      if (fail) return { ok: false, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: [posted ? held(null, { requestId: "extra-a-request-2", needsReprice: false }) : held(null)], rates: {} }) };
    }));
    let posted = false;
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    expect(text(render())).toContain("Withdraw this extra");
    nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props.onChange!({ target: { value: "2" } });
    nodes(render()).find(n => n.props.id === "correct-reason-extra-a")!.props.onChange!({ target: { value: "quantity_corrected" } });
    nodes(render()).find(n => n.type === "button" && text(n) === "Correct the price")!.props.onClick!(); await settle();
    expect(text(render())).toContain("Price corrected against the current order.");
    const buttons = nodes(render()).filter(n => n.type === "button").map(text);
    expect(buttons).toEqual(["Refresh"]);
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correction-superseded"))).toContain("a new approval request replaced the one shown before");
    fail = false;
    nodes(render()).find(n => n.type === "button" && text(n) === "Refresh")!.props.onClick!(); await settle();
    expect(nodes(render()).some(n => n.props["data-testid"] === "correction-superseded")).toBe(false);
    expect(text(render())).toContain("Withdraw this extra");
  });
  for (const failure of ["503", "no answer"] as const) it(`an uncertain correction of a pending request (${failure}) offers only the same command again or Refresh, never Withdraw (desktop review rounds 4 P2, 5 P1)`, async () => {
    let replaced = false;
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "POST") { posts.push(JSON.parse(options.body as string)); replaced = true;
        if (posts.length === 1) { if (failure === "503") return { ok: false, status: 503, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) }; throw new TypeError("Failed to fetch"); }
        return { ok: true, status: 201, json: async () => ({}) }; }
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: [replaced ? held(null, { requestId: "extra-a-request-2", needsReprice: false }) : held(null)], rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props.onChange!({ target: { value: "2" } });
    nodes(render()).find(n => n.props.id === "correct-reason-extra-a")!.props.onChange!({ target: { value: "quantity_corrected" } });
    replaced = false;
    nodes(render()).find(n => n.type === "button" && text(n) === "Correct the price")!.props.onClick!(); await settle();
    replaced = false;
    expect(text(render())).toContain("The correction may already have been saved");
    expect(nodes(render()).filter(n => n.type === "button").map(text)).toEqual(["Send the same correction again", "Refresh"]);
    nodes(render()).find(n => n.type === "button" && text(n) === "Send the same correction again")!.props.onClick!(); await settle();
    expect(posts[1]).toEqual(posts[0]);
    expect(nodes(render()).some(n => n.props["data-testid"] === "correction-uncertain")).toBe(false);
    expect(text(render())).toContain("Price corrected against the current order.");
  });
  it("a slower, older load cannot put back rates in a superseded unit over a newer load (desktop review round 5 P1)", async () => {
    const packs = [{ ...rates[1]!, unit: "pack of 10" }];
    const gates: Array<() => void> = [];
    let lookups = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/revise")) { const n = ++lookups; if (n === 1) await new Promise<void>(resolve => gates.push(resolve)); return { ok: true, json: async () => ({ rates: n === 1 ? rates : packs }) }; }
      return { ok: true, json: async () => ({ role: "surveyor", extras: [held("rejected")], rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    const refresh = nodes(render()).find(n => n.type === "button" && text(n) === "Refresh")!;
    refresh.props.onClick!(); await settle();
    gates.splice(0).forEach(open => open()); await settle();
    nodes(render()).find(n => n.props.id === "correct-qty-extra-a")!.props.onChange!({ target: { value: "2" } });
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-price-preview"))).toContain("per pack of 10");
  });
  it("one dropped rate lookup keeps the others: three jobs, the middle lookup rejects (desktop review round 5 P2)", async () => {
    const three = ["a", "b", "c"].map(k => held("rejected", { extraId: `extra-${k}`, jobId: `job-${k}`, orderReference: `FICTIONAL-${k}` }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("extra-b/revise")) throw new TypeError("Failed to fetch");
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: three, rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    expect(nodes(render()).filter(n => n.type === "button" && text(n) === "Correct the price")).toHaveLength(2);
    expect(text(render())).toContain("Rates could not be loaded for FICTIONAL-b (NETWORK)");
    expect(nodes(render()).filter(n => n.props["data-testid"] === "correct-rates-missing")).toHaveLength(1);
  });
  it("two held extras on one job: the first lookup fails, the second loads the job's rates, so no warning (#1186 round 6 P3-6)", async () => {
    const two = ["a", "b"].map(k => held("rejected", { extraId: `extra-${k}`, jobId: "job-one", orderReference: `FICTIONAL-${k}` }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("extra-a/revise")) return { ok: false, status: 503, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) };
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: two, rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    expect(text(render())).not.toContain("Rates could not be loaded");
    expect(nodes(render()).filter(n => n.type === "button" && text(n) === "Correct the price")).toHaveLength(2);
  });
  it("an older load that fails after a newer one started shows no stale error (#1186 round 6 P3-7)", async () => {
    const gates: Array<() => void> = [];
    let lists = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/revise")) return { ok: true, json: async () => ({ rates }) };
      const n = ++lists;
      if (n === 2) { await new Promise<void>(resolve => gates.push(resolve)); throw new TypeError("Failed to fetch"); }
      return { ok: true, json: async () => ({ role: "surveyor", extras: [held("rejected")], rates: {} }) };
    }));
    render(); const effects = hooks.effects.splice(0); effects.forEach(effect => effect()); await settle();
    // Re-run the mount effect: the same load().catch(setError) path the Refresh button uses.
    const refresh = () => effects.forEach(effect => effect());
    refresh(); await settle(); // load 2 waits at the gate
    refresh(); await settle(); // load 3 finishes
    gates.splice(0).forEach(open => open()); await settle(); // load 2 now fails, but it is no longer the newest
    expect(text(render())).not.toContain("Failed to fetch");
    expect(nodes(render()).filter(n => n.type === "button" && text(n) === "Correct the price")).toHaveLength(1);
  });
  it("a job whose logged-extra rate card the server could not load is named; the list still shows (#1186 round 6 P2-5)", async () => {
    const logged = { ...held(null), state: "logged", outcome: null, quotedPence: null, needsReprice: false, jobId: "job-z", orderReference: "FICTIONAL-z" };
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ role: "surveyor", extras: [logged], rates: {}, rateErrors: ["job-z"] }) })));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    expect(nodes(render()).filter(n => n.props["data-testid"] === "extra-card")).toHaveLength(1);
    expect(text(render())).toContain("Rates could not be loaded for FICTIONAL-z (UNAVAILABLE)");
  });
  it("a failed rate lookup still shows the list and says which extra's rates are missing (desktop review round 4 P2)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/revise")) return { ok: false, status: 503, json: async () => ({ code: "DATABASE_UNAVAILABLE" }) };
      return { ok: true, json: async () => ({ role: "surveyor", extras: [held("rejected")], rates: {} }) };
    }));
    render(); hooks.effects.splice(0).forEach(effect => effect()); await settle();
    expect(nodes(render()).filter(n => n.props["data-testid"] === "extra-card")).toHaveLength(1);
    expect(text(render())).toContain("Rates could not be loaded for FICTIONAL-169 (DATABASE_UNAVAILABLE)");
    expect(nodes(render()).some(n => n.type === "button" && text(n) === "Correct the price")).toBe(false);
    // Round 5 P2: the advice still points to correction, with a refresh, never to withdrawal.
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "correct-rates-missing"))).toContain("has not loaded yet");
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "entitlement-order-revised") ?? { props: {} } as never)).not.toContain("withdraw it");
  });
  it("withdraw names the request on screen; a newer one since (STALE_REVISION) withdraws nothing and reloads to show it (#1186 round 6 P1, 0791)", async () => {
    let replaced = false;
    const f = await open(() => replaced ? held(null, { requestId: "extra-a-request-2", needsReprice: false }) : held(null), "surveyor", [{ ok: false, status: 409, code: "STALE_REVISION" }]);
    nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props.onChange!({ target: { value: "not_done" } });
    replaced = true;
    nodes(render()).find(n => n.type === "button" && text(n) === "Withdraw this extra")!.props.onClick!(); await settle();
    expect(f.posts).toEqual([{ url: "/api/northside/extras/extra-a/withdraw", body: expect.objectContaining({ reasonCode: "not_done", requestId: "extra-a-request" }) }]);
    expect(text(render())).toContain("Nothing was withdrawn: this extra has a newer approval request");
    expect(f.button()).toBeUndefined();
  });
  it("a withdrawal reason chosen for one request is not sent for its replacement after a refresh (#1190 desktop round 2 P1)", async () => {
    let replaced = false;
    const f = await open(() => replaced ? held(null, { requestId: "extra-a-request-2", needsReprice: false }) : held(null));
    const withdrawButton = () => nodes(render()).find(n => n.type === "button" && text(n) === "Withdraw this extra")!;
    nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props.onChange!({ target: { value: "not_done" } });
    expect(withdrawButton().props.disabled).toBe(false);
    // Another action refreshes the list, which now shows the replacement request (same amount, same steps).
    f.change("correct-qty", "2"); f.change("correct-reason", "quantity_corrected");
    replaced = true;
    f.button()!.props.onClick!(); await settle();
    expect(withdrawButton().props.disabled).toBe(true);
    expect(nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props).toMatchObject({ value: "" });
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "withdraw-request-changed"))).toContain("choose the reason again");
    nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props.onChange!({ target: { value: "raised_in_error" } });
    withdrawButton().props.onClick!(); await settle();
    expect(f.posts.at(-1)).toEqual({ url: "/api/northside/extras/extra-a/withdraw", body: expect.objectContaining({ reasonCode: "raised_in_error", requestId: "extra-a-request-2" }) });
  });
  it("a reason chosen for a logged extra (no request yet) is not sent once a refresh shows its first request (#1264 Neon LATER)", async () => {
    let priced = false;
    const quiet = { needsReprice: false, orderChangedSincePrice: false };
    const logged = held(null, { ...quiet, state: "logged", requestId: null, nextStepIndex: null, nextStepRole: null });
    const f = await open(() => priced ? held(null, quiet) : logged, "surveyor", [{ ok: false, status: 409, code: "STALE_REVISION" }]);
    const withdrawButton = () => nodes(render()).find(n => n.type === "button" && text(n) === "Withdraw this extra")!;
    nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props.onChange!({ target: { value: "not_done" } });
    expect(withdrawButton().props.disabled).toBe(false);
    // The extra was priced meanwhile: the withdraw names no request, is refused as stale, and the reload shows the first request.
    priced = true;
    withdrawButton().props.onClick!(); await settle();
    expect(f.posts).toEqual([{ url: "/api/northside/extras/extra-a/withdraw", body: expect.objectContaining({ reasonCode: "not_done", requestId: null }) }]);
    expect(withdrawButton().props.disabled).toBe(true);
    expect(nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props).toMatchObject({ value: "" });
    expect(text(nodes(render()).find(n => n.props["data-testid"] === "withdraw-request-changed"))).toContain("choose the reason again");
    // A direct press on the unbound button sends nothing.
    withdrawButton().props.onClick!(); await settle();
    expect(f.posts).toHaveLength(1);
    nodes(render()).find(n => n.props.id === "withdraw-extra-a")!.props.onChange!({ target: { value: "raised_in_error" } });
    withdrawButton().props.onClick!(); await settle();
    expect(f.posts.at(-1)).toEqual({ url: "/api/northside/extras/extra-a/withdraw", body: expect.objectContaining({ reasonCode: "raised_in_error", requestId: "extra-a-request" }) });
  });
  it("a cleared hold (INVALID_TRANSITION) reloads, and the obsolete control goes away (desktop review P2-4)", async () => {
    let needs = true;
    const f = await open(() => held("rejected", { needsReprice: needs }), "surveyor", [{ ok: false, status: 409, code: "INVALID_TRANSITION" }]);
    f.change("correct-qty", "2");
    needs = false;
    f.button()!.props.onClick!(); await settle();
    expect(f.button()).toBeUndefined();
    expect(text(render())).toContain("Revise this extra");
  });
  it("a rejected extra since marked a duplicate offers neither correction nor revision (desktop review P2-6)", async () => {
    const f = await open(held("rejected", { state: "duplicate" }));
    expect(f.button()).toBeUndefined();
    expect(text(render())).not.toContain("Revise this extra");
  });
  it("an approved held price keeps the revise control (pre-review P2-2)", async () => {
    const f = await open(held(null, { state: "approved", outcome: "approved" }));
    expect(f.button()).toBeUndefined();
    expect(text(render())).toContain("Revise this extra");
  });
  it("retries with the same command after an uncertain answer, and a new one after a refusal", async () => {
    const f = await open(held("rejected"), "surveyor", [{ ok: false, status: 503, code: "DATABASE_UNAVAILABLE" }, { ok: false, status: 422, code: "INVALID_COMMAND" }, { ok: false, status: 503, code: "DATABASE_UNAVAILABLE" }]);
    const again = () => nodes(render()).find(n => n.type === "button" && text(n) === "Send the same correction again")!;
    f.change("correct-qty", "2");
    f.button()!.props.onClick!(); await settle();
    again().props.onClick!(); await settle();
    expect(text(render())).toContain("That step was refused (INVALID_COMMAND).");
    f.button()!.props.onClick!(); await settle();
    again().props.onClick!(); await settle();
    const ids = f.posts.map(p => p.body.commandId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
    expect(ids[3]).toBe(ids[2]);
    expect(f.posts[1]!.body).toEqual(f.posts[0]!.body);
  });
});
