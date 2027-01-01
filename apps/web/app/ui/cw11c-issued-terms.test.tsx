// CW-11c outside review V11: the acceptance panel states the sent document's own total, never the lines repriced since.
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
let workspaceTreatment: string | undefined;
import { QuoteEditor } from "./quote-editor";
import type { PendingAcceptance, QuoteAcceptanceRead } from "./quote-acceptance-read";

const hooks = vi.hoisted(() => {
  let cursor = 0, writes = 0;
  const slots: any[] = [], effects: (() => void)[] = [];
  const unmount = () => {
    for (const slot of slots) if (slot?.cleanup) { const cleanup = slot.cleanup; slot.cleanup = undefined; cleanup(); }
    effects.length = 0;
  };
  return {
    unmount,
    reset() { unmount(); cursor = 0; writes = 0; slots.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    writes() { return writes; },
    useState(initial: any) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value: any) => { writes++; slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    useMemo(fn: () => unknown) { return fn(); },
    useEffect(fn: () => void | (() => void), deps: unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old || !deps.every((value, i) => Object.is(value, old.deps[i]))) {
        const effect = { deps, cleanup: undefined as void | (() => void) }; slots[index] = effect;
        effects.push(() => { old?.cleanup?.(); effect.cleanup = fn(); });
      }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof React>(), useContext: () => 0, ...hooks }));
type Node = React.ReactElement<Record<string, any>>;
function elements(tree: React.ReactNode, inherited = false): { node: Node; disabled: boolean }[] {
  if (Array.isArray(tree)) return tree.flatMap(child => elements(child, inherited));
  if (!React.isValidElement<Record<string, any>>(tree)) return [];
  const disabled = inherited || !!tree.props.disabled;
  return [{ node: tree, disabled }, ...elements(tree.props.children, inherited || (tree.type === "fieldset" && disabled))];
}
function text(tree: React.ReactNode): string {
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (React.isValidElement<Record<string, any>>(tree)) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
function button(tree: React.ReactNode, name: string) { return elements(tree).find(({ node }) => node.type === "button" && text(node) === name)!; }
function click(tree: React.ReactNode, name: string) {
  const found = button(tree, name); expect(found, name).toBeDefined(); expect(found.disabled, name).toBe(false);
  found.node.props.onClick();
}
const jobId = "11111111-1111-4111-8111-111111111112", nextJob = "11111111-1111-4111-8111-111111111113";
const documentId = "21111111-1111-4111-8111-111111111112", bindingId = "31111111-1111-4111-8111-111111111112";
const scopeId = "41111111-1111-4111-8111-111111111112", lineId = "51111111-1111-4111-8111-111111111112";
const hash = "a".repeat(64), settle = () => new Promise<void>(resolve => setImmediate(resolve));
type Command = PendingAcceptance["command"];
const source = [{ id: lineId, scopeItemId: scopeId, description: "Paint fictional room", quantity: "1", unit: "job", rate: 100000, origin: "proposal" as const, status: "accepted", reason: "", category: "decorating" }];
const line = { id: lineId, scopeItemId: scopeId, scopeRevisionId: scopeId, description: source[0]!.description, origin: "captured", included: true, exclusionReason: null, quantity: "1", unit: "job", unitRatePence: 100000, discountPercent: "0", taxTreatment: "standard_rate_20", rateProvenance: "entered", category: "decorating", region: null };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const empty = (id = jobId): QuoteAcceptanceRead => ({ version: 1, environment: "synthetic_demo", jobId: id, jobStatus: "quoting", jobRevision: 1, currentDocument: { id: documentId, version: 1, hash, netPence: 100000, totalPence: 120000 }, activeAcceptance: null, events: [], effects: { platformObligations: 0, settlements: 0, recoveryFees: 0 } });
let saved: Map<string, QuoteAcceptanceRead>, onCommitted: Mock<() => Promise<void>>;
let post: (command: Command, id: string) => Promise<Response>;
let read: (id: string) => Promise<Response>;
function commit(command: Command, id = jobId): QuoteAcceptanceRead {
  const view: QuoteAcceptanceRead = { ...empty(id), jobStatus: "accepted", jobRevision: 2,
    activeAcceptance: { id: crypto.randomUUID(), documentId: command.documentId, documentHash: command.documentHash, documentVersion: command.documentVersion, netPence: 100000, totalPence: 120000, actor: "Practice firm (builder)", acceptedAt: command.acceptedAt, method: command.statedMethod as "email", statedCustomerName: command.statedCustomerName.trim(), sourceEvidence: "No supporting evidence attached" },
    events: [{ id: crypto.randomUUID(), kind: "accepted", documentVersion: command.documentVersion, documentHash: command.documentHash, occurredAt: command.acceptedAt, actor: "Practice firm (builder)" }],
  };
  saved.set(id, view); return view;
}
const props = { jobId, source, questions: [], back() {}, practiceTools: null, proofStage: null, finalAccount: null };
function render(id = jobId, extra: Partial<React.ComponentProps<typeof QuoteEditor>> = {}) { hooks.render(); const tree = QuoteEditor({ ...props, jobId: id, onCommitted, ...extra }); hooks.effects(); return tree; }
const posts = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).endsWith("/quotes/acceptance") && init?.method === "POST");
const mutations = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
const accepted = (tree: React.ReactNode) => elements(tree).some(({ node }) => node.props["aria-label"] === "Accepted terms");
async function prepare(id = jobId) {
  render(id); await settle();
  click(render(id), "Preview this quote"); await settle();
  expect(button(render(id), "Record practice acceptance").disabled).toBe(false);
}
beforeEach(() => {
  hooks.reset(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-19T13:00:00.000Z"));
  vi.stubGlobal("React", React); vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  workspaceTreatment = undefined; saved = new Map([[jobId, empty()], [nextJob, empty(nextJob)]]); onCommitted = vi.fn(async () => undefined);
  post = async (command, id) => response(commit(command, id)); read = async id => response(saved.get(id));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const id = /^\/api\/jobs\/([^/]+)/u.exec(url)?.[1] ?? jobId;
    if (url.endsWith("/parties")) return response({ current: { customer: { name: "Practice Customer" } }, currentIds: { bindingId } });
    if (url.endsWith("/quotes")) return response({ version: 1, environment: "synthetic_demo", jobId: id, scope: [], draft: { id, revision: 1, currentRevisionId: id }, revisions: [{ id, revision: 1, previousRevisionId: null, netPence: 100000, taxPence: 20000, totalPence: 120000, issuable: true, blockers: [], lines: [line] }], ...(workspaceTreatment ? { taxTreatment: workspaceTreatment } : {}) });
    if (url.endsWith("/activation")) return response({ version: 1, environment: "synthetic_demo", jobId: id, jobStatus: "quoting", jobRevision: 1, activation: null, effects: { activations: 0, capSnapshots: 0, simulatedObligations: 0, settlements: 0, platformJournals: 0, realExternalActions: 0 } });
    if (url.endsWith("/preview")) return response({ view: { documentId, documentVersion: 1, contentHash: hash, status: "simulated_delivery" }, document: { documentVersion: 1, reference: "Q-TEST", totalPence: 120000, lines: [{}], jobParties: { bindingId }, customer: { name: "Practice Customer" }, issuer: { name: "Practice firm" } } });
    if (url.endsWith("/delivery")) return response({ documentId, documentVersion: 1, status: "simulated_delivery", acceptedDocumentReferences: {} });
    if (url.endsWith("/acceptance")) return init?.method === "POST" ? post(JSON.parse(init.body as string), id) : read(id);
    throw new Error(`Unexpected request ${url}`);
  }));
});
afterEach(() => { hooks.unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const exactTerms = (tree: React.ReactNode) => elements(tree).map(({ node }) => node).filter(node => node.type === "p").map(text).find(value => value.startsWith("Exact terms"));

it("the exact terms stay the sent document's £1,200 when the lines on screen are priced differently after the preview", async () => {
  // Any repricing on screen (an unsaved edit here; a changed VAT answer on a reopened job) must not change the terms
  // the builder records the customer as accepting: those are the sent document's.
  await prepare();
  const rate = elements(render()).find(({ node }) => node.props["aria-label"] === "Unit rate Paint fictional room")!;
  rate.node.props.onChange({ target: { value: "900" } }); await settle();
  expect(text(render())).toContain("£1,080.00");
  expect(exactTerms(render())).toBe("Exact terms: document v1 · £1,200.00");
});

it("states the same sent total when nothing has changed", async () => {
  await prepare();
  expect(exactTerms(render())).toBe("Exact terms: document v1 · £1,200.00");
});

// Outside review X3 (V11 P1-2 in the browser): after the builder changes their VAT answer, the editor stamps the new
// mode on the lines it shows. That stamp alone is not an unsaved change, so Preview still reopens the copy the customer
// holds (the server returns the sent document for the saved revision); a real edit still needs a save first.
it("a changed VAT answer alone doesn't block Preview, so the sent customer copy can be reopened without a save", async () => {
  workspaceTreatment = "not_vat_registered";
  render(); await settle();
  const tree = render();
  expect(text(tree)).not.toContain("Save the draft revision before previewing");
  click(tree, "Preview this quote"); await settle();
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/preview"))).toHaveLength(1);
  expect(mutations().filter(([url]) => String(url).endsWith("/quotes"))).toHaveLength(0);
});

it("a real edit after a changed VAT answer still has to be saved before Preview", async () => {
  workspaceTreatment = "not_vat_registered";
  render(); await settle();
  const rate = elements(render()).find(({ node }) => node.props["aria-label"] === "Unit rate Paint fictional room")!;
  rate.node.props.onChange({ target: { value: "900" } }); await settle();
  expect(button(render(), "Preview this quote").disabled).toBe(true);
});
