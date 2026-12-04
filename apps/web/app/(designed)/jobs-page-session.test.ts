// The designed job list and decisions reads (useJobs, which reloads on every window focus, and useAttention) are bound
// to the session their page was loaded under. Drives the shell's real read through the real /api/session, /api/jobs
// and /api/decisions routes with only the database and cookie jar stubbed: in the shared example firm every anonymous
// session has the same tenant, so the tenant check alone would let firm A's page list session B's jobs after a switch.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const SHARED_TENANT = "11111111-1111-4111-8111-111111111111";
const SESSION_A = "00000000-0000-4000-8000-00000000000a", SESSION_B = "00000000-0000-4000-8000-00000000000b";
const stub = vi.hoisted(() => ({ cookie: undefined as string | undefined, parties: vi.fn(), decisions: vi.fn() }));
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
    useEffect(callback: () => (() => void) | void, deps: unknown[]) {
      const index = cursor++, old = slots[index] as unknown[] | undefined;
      if (!old || !deps.every((value, i) => Object.is(value, old[i]))) { slots[index] = deps; effects.push(() => { callback(); }); }
    },
  };
});
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useState: (initial: unknown) => hooks.useState(initial), useEffect: (callback: () => (() => void) | void, deps: unknown[]) => hooks.useEffect(callback, deps) }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => name === "jg_session" && stub.cookie ? { value: stub.cookie } : undefined }) }));
vi.mock("../lib/synthetic-server", async original => ({ ...await original<typeof import("../lib/synthetic-server")>(), practiceFailure: () => null,
  syntheticWorkspace: async () => ({ tenants: [{ id: SHARED_TENANT, name: "Example firm" }], jobs: [], blankCompany: false, linkedCompany: false }) }));
vi.mock("../lib/workspace-server", () => ({ workspaceApplication: async () => ({ parties: { list: stub.parties }, customerInvoice: { listForJobs: async () => [] }, decisions: { list: stub.decisions } }) }));

import { GET as session } from "../api/session/route";
import { GET as jobs } from "../api/jobs/route";
import { GET as decisions } from "../api/decisions/route";
import { readJson, useJobs, useWorkspace } from "./designed-ui";
import { sessionResponseV1 } from "../lib/contracts";
import { NextRequest } from "next/server";

const job = (session: string) => ({ id: `30000000-0000-4000-8000-00000000000${session.at(-1)}`, title: `Job of session ${session.at(-1)}`, status: "draft", customerLabel: "C", siteLabel: "S" });
const routes: Record<string, (request: NextRequest) => Promise<Response>> = { "/api/jobs": jobs, "/api/decisions": decisions };
const routes2: Record<string, () => Promise<Response>> = { "/api/session": () => session() };
const hooksOn = { beforeDecisions: undefined as undefined | (() => void) };
const fetches = vi.fn(async (url: string, init?: RequestInit) => {
  const path = new URL(url, "https://practice.invalid").pathname;
  if (routes2[path]) return routes2[path]!();
  if (path === "/api/decisions") hooksOn.beforeDecisions?.();
  return routes[path]!(new NextRequest(`https://practice.invalid${url}`, init as never));
});
const listeners = new Map<string, Set<() => void>>();
const windowStub = { addEventListener: (name: string, fn: () => void) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(fn); },
  removeEventListener: (name: string, fn: () => void) => { listeners.get(name)?.delete(fn); } };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  vi.stubGlobal("fetch", fetches);
  vi.stubGlobal("window", windowStub); listeners.clear(); hooks.reset(); hooksOn.beforeDecisions = undefined;
  stub.parties.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({ jobs: [job(sessionId)] }));
  stub.decisions.mockImplementation(async () => ({ version: "decision-inbox.v1", decisions: [{ id: `finding-of-${stub.cookie}` }], counts: { mandatory: 0, advisory: 0, pending: 1 } }));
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
