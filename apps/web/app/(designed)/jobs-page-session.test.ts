// The designed job list and decisions reads (useJobs, which reloads on every window focus, and useAttention) are bound
// to the session their page was loaded under. Drives the shell's real read through the real /api/session, /api/jobs
// and /api/decisions routes with only the database and cookie jar stubbed: in the shared example firm every anonymous
// session has the same tenant, so the tenant check alone would let firm A's page list session B's jobs after a switch.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const SHARED_TENANT = "11111111-1111-4111-8111-111111111111";
const SESSION_A = "00000000-0000-4000-8000-00000000000a", SESSION_B = "00000000-0000-4000-8000-00000000000b";
const stub = vi.hoisted(() => ({ cookie: undefined as string | undefined, parties: vi.fn(), decisions: vi.fn(), dismiss: vi.fn() }));
// A minimal hook runner (as in real-designed-screens.test.tsx): drives the real useJobs/useWorkspace effects.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: unknown[] = [], effects: (() => void)[] = [];
  return {
    reset() { slots.length = 0; effects.length = 0; cursor = 0; },
    render() { cursor = 0; },
    flush() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: unknown) => { slots[index] = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[index]) : value; }];
    },
    useRef(initial: unknown) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useCallback(fn: unknown, deps: unknown[]) {
      const index = cursor++, old = slots[index] as { fn: unknown; deps: unknown[] } | undefined;
      if (!old || !deps.every((value, i) => Object.is(value, old.deps[i]))) slots[index] = { fn, deps };
      return (slots[index] as { fn: unknown }).fn;
    },
    useEffect(callback: () => (() => void) | void, deps: unknown[]) {
      const index = cursor++, old = slots[index] as unknown[] | undefined;
      if (!old || !deps.every((value, i) => Object.is(value, old[i]))) { slots[index] = deps; effects.push(() => { callback(); }); }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => hooks.useState(initial), useEffect: (callback: () => (() => void) | void, deps: unknown[]) => hooks.useEffect(callback, deps),
  useRef: (initial: unknown) => hooks.useRef(initial), useCallback: (fn: unknown, deps: unknown[]) => hooks.useCallback(fn, deps) }));
vi.mock("next/link", () => ({ default: () => null }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => name === "jg_session" && stub.cookie ? { value: stub.cookie } : undefined }) }));
vi.mock("../lib/synthetic-server", async original => ({ ...await original<typeof import("../lib/synthetic-server")>(), practiceFailure: () => null,
  syntheticWorkspace: async () => ({ tenants: [{ id: SHARED_TENANT, name: "Example firm" }], jobs: [], blankCompany: false, linkedCompany: false }) }));
vi.mock("../lib/workspace-server", () => ({ workspaceApplication: async () => ({ parties: { list: stub.parties }, customerInvoice: { listForJobs: async () => [] }, decisions: { list: stub.decisions, dismiss: stub.dismiss } }) }));

import { GET as session } from "../api/session/route";
import { GET as jobs } from "../api/jobs/route";
import { GET as decisions, POST as dismissDecision } from "../api/decisions/route";
import { MessagesEntry, Panel, SearchEntry, readJson, readPracticeSent, useAttention, useJobs, useWorkspace, type Workspace } from "./designed-ui";
import { DecisionInbox } from "../ui/decision-inbox";
import * as React from "react";
import type { ReactElement, ReactNode } from "react";
import { sessionResponseV1 } from "../lib/contracts";
import { NextRequest } from "next/server";

const job = (session: string) => ({ id: `30000000-0000-4000-8000-00000000000${session.at(-1)}`, title: `Job of session ${session.at(-1)}`, status: "draft", customerLabel: "C", siteLabel: "S" });
const routes: Record<string, (request: NextRequest) => Promise<Response>> = { "/api/jobs": jobs, "/api/decisions": decisions };
const routes2: Record<string, () => Promise<Response>> = { "/api/session": () => session() };
const hooksOn = { beforeDecisions: undefined as undefined | (() => void) };
const fetches = vi.fn(async (url: string, init?: RequestInit) => {
  const path = new URL(url, "https://practice.invalid").pathname;
  if (routes2[path]) return routes2[path]!();
  if (path === "/api/decisions" && init?.method === "POST") return dismissDecision(new Request(`https://practice.invalid${url}`, init));
  if (path === "/api/decisions") hooksOn.beforeDecisions?.();
  return routes[path]!(new NextRequest(`https://practice.invalid${url}`, init as never));
});
const listeners = new Map<string, Set<() => void>>();
const documentStub = { visibilityState: "visible", addEventListener: (name: string, fn: () => void) => windowStub.addEventListener(`doc:${name}`, fn), removeEventListener: (name: string, fn: () => void) => windowStub.removeEventListener(`doc:${name}`, fn) };
// The first element in a tree that matches, without rendering any component.
const find = (node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined => {
  if (Array.isArray(node)) { for (const child of node) { const hit = find(child, match); if (hit) return hit; } return undefined; }
  if (node && typeof node === "object" && "props" in node) { const element = node as ReactElement<Record<string, unknown>>; if (match(element)) return element; return find(element.props.children as ReactNode, match); }
  return undefined;
};
const visibleAgain = () => { for (const fn of listeners.get("doc:visibilitychange") ?? []) fn(); };
// Every element key and text in a rendered tree, without rendering any component.
const collect = (node: ReactNode, out: string[] = []): string[] => {
  if (Array.isArray(node)) { for (const child of node) collect(child, out); return out; }
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (node && typeof node === "object" && "props" in node) { const element = node as ReactElement<{ children?: ReactNode }>; if (element.key) out.push(`key:${element.key}`); collect(element.props.children, out); }
  return out;
};
const windowStub = {
  dispatchEvent(event: Event) { for (const fn of listeners.get(event.type) ?? []) (fn as (e: Event) => void)(event); },
  addEventListener: (name: string, fn: () => void) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(fn); },
  removeEventListener: (name: string, fn: () => void) => { listeners.get(name)?.delete(fn); } };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const advisory = {
  id: "advisory-1", findingId: "finding-1", title: "Advisory one", detail: "Secret detail",
  classification: "advisory", resolution: "open", source: { type: "t", subjectRef: "s", snapshotRevision: 1 },
  rule: { id: "r", version: "v" }, actionHref: `/jobs/${job(SESSION_A).id}#materials-review`,
  fingerprint: "f".repeat(64), jobId: job(SESSION_A).id, jobLabel: "J", authorizedAction: false,
};
const inbox = (row: unknown) => ({ version: "decision-inbox.v1", decisions: [row], counts: { mandatory: 0, advisory: 1, pending: 1 } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  vi.stubGlobal("fetch", fetches);
  vi.stubGlobal("window", windowStub); vi.stubGlobal("document", documentStub); vi.stubGlobal("React", React); listeners.clear(); hooks.reset(); hooksOn.beforeDecisions = undefined;
  stub.parties.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({ jobs: [job(sessionId)] }));
  stub.decisions.mockImplementation(async () => inbox({ ...advisory, id: `finding-of-${stub.cookie}` }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function loadPage(cookie: string) {
  stub.cookie = cookie;
  return sessionResponseV1.parse(await (await session()).json()).pageSession;
}
const listJobs = (pageSession?: string) => readJson(`/api/jobs?tenantId=${SHARED_TENANT}`, undefined, pageSession) as Promise<{ jobs: { title: string }[] }>;

it("a page lists its own session's jobs and decisions", async () => {
  const pageA = await loadPage(SESSION_A);
  expect((await listJobs(pageA)).jobs.map(item => item.title)).toEqual(["Job of session a"]);
  expect(await readJson(`/api/decisions?tenantId=${SHARED_TENANT}`, undefined, pageA)).toMatchObject({ decisions: [{ id: `finding-of-${SESSION_A}` }] });
});

it("after session B signs in in another tab, session A's page reload (focus) is refused and lists nothing of B's", async () => {
  const pageA = await loadPage(SESSION_A);
  stub.cookie = SESSION_B; // the other tab's sign-in replaces the shared cookie; the tenant stays the same
  await expect(listJobs(pageA)).rejects.toThrow("SESSION_CHANGED");
  await expect(readJson(`/api/decisions?tenantId=${SHARED_TENANT}`, undefined, pageA)).rejects.toThrow("SESSION_CHANGED");
  expect(stub.parties).not.toHaveBeenCalled(); expect(stub.decisions).not.toHaveBeenCalled();
  // A page loaded under B lists only B's job.
  const pageB = await loadPage(SESSION_B);
  expect((await listJobs(pageB)).jobs.map(item => item.title)).toEqual(["Job of session b"]);
});

it("the mounted job list's focus reload after a switch shows nothing of the other session (real useJobs wiring)", async () => {
  const pageA = await loadPage(SESSION_A);
  const run = () => { hooks.render(); const result = useJobs(SHARED_TENANT, pageA); hooks.flush(); return result; };
  run(); await settle();
  expect(run().jobs?.map(item => item.title)).toEqual(["Job of session a"]);
  stub.cookie = SESSION_B; stub.parties.mockClear();
  for (const fn of listeners.get("focus") ?? []) fn();
  await settle();
  const after = run();
  expect(after.jobs).toBeNull(); expect(after.failed).toBe(true); expect(after.changed).toBe(true);
  expect(stub.parties).not.toHaveBeenCalled();
});

it("a switch between the session read and the decisions read never mounts the page for the old session", async () => {
  stub.cookie = SESSION_A;
  hooksOn.beforeDecisions = () => { stub.cookie = SESSION_B; };
  const run = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
  run(); await settle(); await settle();
  expect(run()).toEqual({ state: "changed" });
  expect(stub.decisions).not.toHaveBeenCalled();
});

it("a sign-out between the session read and the decisions read shows the signed-out screen, not the old workspace", async () => {
  stub.cookie = SESSION_A;
  hooksOn.beforeDecisions = () => { stub.cookie = undefined; };
  const run = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
  run(); await settle(); await settle();
  expect(run()).toEqual({ state: "signed-out" });
});

it("a session answer without a page binding never loads a designed workspace or reads decisions unbound", async () => {
  stub.cookie = SESSION_A;
  routes2["/api/session"] = async () => { const body = await (await session()).json() as Record<string, unknown>; delete body.pageSession; return Response.json(body); };
  try {
    const run = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
    run(); await settle(); await settle();
    expect(run()).toEqual({ state: "error" });
    expect(fetches.mock.calls.map(([url]) => url)).toEqual(["/api/session"]);
  } finally { routes2["/api/session"] = () => session(); }
});

it("Messages on a screen with no verified workspace (session changed, signed out, loading) reads nothing", async () => {
  const placeholder = MessagesEntry({ workspace: null, focus: "doc", close: () => undefined });
  expect(placeholder.type).toBe(Panel);
  expect(collect(placeholder).join(" ")).not.toMatch(/Sent/u);
  expect(fetches).not.toHaveBeenCalled();
  const workspace = { tenantId: SHARED_TENANT, pending: 0, decisions: null, session: { version: 1, principal: { displayName: "A" }, tenants: [], pageSession: "p" } } as Workspace;
  expect((MessagesEntry({ workspace, focus: null, close: () => undefined }).type as { name: string }).name).toBe("MessagesPanel");
});

it("the mounted Check inbox hides its decisions while revalidating on tab return, and keeps them hidden after a sign-out", async () => {
  const pageA = await loadPage(SESSION_A);
  const props = { close: () => undefined, tenantId: SHARED_TENANT, onCounts: () => undefined, pageSession: pageA };
  const run = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return collect(tree); };
  run(); await settle();
  expect(run()).toContain(`key:finding-of-${SESSION_A}`);
  stub.cookie = undefined; // another tab signed out
  for (const fn of listeners.get("focus") ?? []) fn();
  expect(run()).not.toContain(`key:finding-of-${SESSION_A}`); // hidden while the bound read is pending
  await settle();
  const after = run();
  expect(after).not.toContain(`key:finding-of-${SESSION_A}`);
  expect(after).toContain("You are signed out. Sign in again to see decisions.");
});

it("the page becoming visible again (no window focus) reloads the bound job list and the Check attention reads", async () => {
  const pageA = await loadPage(SESSION_A);
  const workspace = { tenantId: SHARED_TENANT, pending: 0, decisions: null, session: { version: 1, principal: { displayName: "A" }, tenants: [], pageSession: pageA } } as Workspace;
  const run = () => { hooks.render(); const jobs = useJobs(SHARED_TENANT, pageA); const attention = useAttention(workspace, jobs.jobs, {}); hooks.flush(); return { jobs, attention }; };
  run(); await settle(); await settle();
  expect(run().jobs.jobs?.map(item => item.title)).toEqual(["Job of session a"]);
  stub.cookie = SESSION_B; stub.parties.mockClear(); stub.decisions.mockClear();
  visibleAgain();
  await settle(); await settle();
  const after = run();
  expect(after.jobs.jobs).toBeNull(); expect(after.jobs.changed).toBe(true);
  expect(after.attention.items).toEqual([]);
  expect(stub.parties).not.toHaveBeenCalled(); expect(stub.decisions).not.toHaveBeenCalled();
});

it("Search on a screen with no verified workspace reads nothing", () => {
  const placeholder = SearchEntry({ workspace: null, close: () => undefined });
  expect(placeholder.type).toBe(Panel);
  expect(fetches).not.toHaveBeenCalled();
});

it("a 401 on dismissing a selected decision hides the inbox and its selection", async () => {
  const pageA = await loadPage(SESSION_A);
  stub.decisions.mockImplementation(async () => inbox(advisory));
  const props = { close: () => undefined, tenantId: SHARED_TENANT, onCounts: () => undefined, pageSession: pageA };
  const render = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return tree; };
  render(); await settle();
  (find(render(), element => element.key === "advisory-1")!.props.onClick as () => void)();
  const selected = render();
  expect(collect(selected)).toContain("Secret detail");
  stub.cookie = undefined; // signed out elsewhere: the POST gets 401
  (find(selected, element => collect(element.props.children as ReactNode).includes("Dismiss suggestion") && element.type === "button")!.props.onClick as () => void)();
  await settle(); await settle();
  const after = collect(render());
  expect(after).not.toContain("Secret detail"); expect(after).not.toContain("key:advisory-1");
  expect(after).toContain("You are signed out. Nothing was dismissed. Sign in again to see decisions.");
  expect(stub.dismiss).not.toHaveBeenCalled();
});

it("a truncated inbox answer on tab return keeps the decisions hidden and says it could not load", async () => {
  const pageA = await loadPage(SESSION_A);
  const props = { close: () => undefined, tenantId: SHARED_TENANT, onCounts: () => undefined, pageSession: pageA };
  const run = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return collect(tree); };
  run(); await settle();
  expect(run()).toContain(`key:finding-of-${SESSION_A}`);
  routes2["/api/decisions"] = async () => new Response("{\"version\":\"decision-inbox.v1\",\"decis", { status: 200 });
  try {
    visibleAgain(); await settle(); await settle();
    const after = run();
    expect(after).not.toContain(`key:finding-of-${SESSION_A}`);
    expect(after).toContain("Decisions could not load");
  } finally { delete routes2["/api/decisions"]; }
});

it.each(["jobs", "decisions"])("a bound %s refusal removes the workspace supplying the rail and Settings", async path => {
  stub.cookie = SESSION_A;
  const render = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
  render(); await settle();
  const before = render();
  expect(before).toMatchObject({ state: "ready", workspace: { pending: 1, session: { tenants: [{ name: "Example firm" }] } } });
  if (before.state !== "ready") throw new Error("Workspace did not load");
  stub.cookie = SESSION_B;
  await expect(readJson(`/api/${path}?tenantId=${SHARED_TENANT}`, undefined, before.workspace.session.pageSession)).rejects.toThrow("SESSION_CHANGED");
  expect(render()).toEqual({ state: "changed" });
});

it.each(["CONFLICT", "not JSON", "null"])("a different 409 (%s) is a read failure, not an account switch", async body => {
  const pageA = await loadPage(SESSION_A);
  const workspace = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
  workspace(); await settle();
  const before = workspace();
  expect(before.state).toBe("ready");
  vi.stubGlobal("fetch", async () => new Response(body === "CONFLICT" ? JSON.stringify({ code: body }) : body, { status: 409 }));
  await expect(listJobs(pageA)).rejects.toThrow("UNAVAILABLE");
  expect(await readPracticeSent(pageA, SHARED_TENANT)).toBe("failed");
  expect(workspace()).toBe(before);
  hooks.reset();
  const props = { close: vi.fn(), tenantId: SHARED_TENANT, onCounts: vi.fn(), pageSession: pageA };
  const render = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return collect(tree); };
  render(); await settle();
  expect(render()).toContain("Decisions could not load");
});

it.each([null, { ...advisory, title: {} }, { ...advisory, source: null }, { ...advisory, rule: {} },
  { ...advisory, actionHref: {} }])("rejects a malformed Check row before rendering or selecting it (%#)", async row => {
  const props = { close: vi.fn(), tenantId: SHARED_TENANT, onCounts: vi.fn(), pageSession: await loadPage(SESSION_A) };
  const render = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return collect(tree); };
  stub.decisions.mockResolvedValue(inbox(row));
  render(); await settle();
  expect(render()).toContain("Decisions could not load");
  expect(props.onCounts).not.toHaveBeenCalled();
});

it("a malformed Check reload clears the previous selection without publishing new counts", async () => {
  const props = { close: vi.fn(), tenantId: SHARED_TENANT, onCounts: vi.fn(), pageSession: await loadPage(SESSION_A) };
  const render = () => { hooks.render(); const tree = DecisionInbox(props); hooks.flush(); return tree; };
  render(); await settle();
  (find(render(), element => element.key === `finding-of-${SESSION_A}`)!.props.onClick as () => void)();
  expect(collect(render())).toContain("Secret detail");
  props.onCounts.mockClear();
  stub.decisions.mockResolvedValue(inbox({ ...advisory, source: null }));
  visibleAgain(); await settle();
  const after = collect(render());
  expect(after).toContain("Decisions could not load");
  expect(after).not.toContain("Secret detail");
  expect(after).not.toContain(`key:finding-of-${SESSION_A}`);
  expect(props.onCounts).not.toHaveBeenCalled();
});

it.each(["read", "dismiss"])("a Check %s refused after a switch clears the selected row and the workspace", async action => {
  const props = { close: vi.fn(), tenantId: SHARED_TENANT, onCounts: vi.fn(), pageSession: await loadPage(SESSION_A) };
  const render = () => {
    hooks.render();
    const [load] = useWorkspace();
    const tree = DecisionInbox(props);
    hooks.flush();
    return { load, tree };
  };
  render(); await settle();
  (find(render().tree, element => element.key === `finding-of-${SESSION_A}`)!.props.onClick as () => void)();
  const selected = render();
  expect(selected.load.state).toBe("ready");
  expect(collect(selected.tree)).toContain("Secret detail");
  stub.cookie = SESSION_B;
  if (action === "read") visibleAgain();
  else (find(selected.tree, el => el.type === "button" && el.props.children === "Dismiss suggestion")!.props.onClick as () => void)();
  await settle();
  const after = render();
  expect(after.load).toEqual({ state: "changed" });
  expect(collect(after.tree)).not.toContain("Secret detail");
  expect(stub.dismiss).not.toHaveBeenCalled();
});

it("a refusal for a previous page cannot clear a newer workspace", async () => {
  const pageA = await loadPage(SESSION_A);
  stub.cookie = SESSION_B;
  const render = () => { hooks.render(); const [load] = useWorkspace(); hooks.flush(); return load; };
  render(); await settle();
  const current = render();
  expect(current.state).toBe("ready");
  await expect(listJobs(pageA)).rejects.toThrow("SESSION_CHANGED");
  expect(render()).toBe(current);
});
