// The Sent panel reads for the session its page was loaded under, never for whatever cookie the browser holds now.
// Drives the panel's real read through the real /api/session and /api/practice-sent routes, with only the database
// and cookie jar stubbed: firm A's page must never show firm B's Sent rows after B signs in in another tab.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({ cookie: undefined as string | undefined, list: vi.fn(), pair: vi.fn(), auth: vi.fn(), pool: {} }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => name === "jg_session" && stub.cookie ? { value: stub.cookie } : undefined }) }));
vi.mock("@jobguard/db", async original => ({ ...await original<typeof import("@jobguard/db")>(), authenticatePracticeSession: stub.auth, PracticeSentRepository: class { list = stub.list; } }));
vi.mock("../lib/linked-practice-entry", async original => ({ ...await original<typeof import("../lib/linked-practice-entry")>(), enforcePracticePair: stub.pair }));
vi.mock("../lib/synthetic-server", async original => ({ ...await original<typeof import("../lib/synthetic-server")>(), syntheticPool: () => stub.pool,
  practiceFailure: () => null, syntheticWorkspace: async () => ({ tenants: [{ id: stub.cookie === FIRM_A ? TENANT_A : TENANT_B, name: "Firm" }], blankCompany: true, linkedCompany: true }) }));

import { GET as session } from "../api/session/route";
import { GET as practiceSent } from "../api/practice-sent/route";
import { readPracticeSent, sentVisibilityStep } from "./designed-ui";
import { PAGE_SESSION_HEADER } from "../lib/page-session";
import { PAGE_SESSION_HEADER as CLIENT_HEADER } from "../lib/page-session-header";
import { sessionResponseV1 } from "../lib/contracts";

const FIRM_A = "00000000-0000-4000-8000-00000000000a", FIRM_B = "00000000-0000-4000-8000-00000000000b";
const TENANT_A = "10000000-0000-4000-8000-00000000000a", TENANT_B = "10000000-0000-4000-8000-00000000000b";
const row = (firm: string) => ({ kind: "quote", sendId: `send-${firm}`, jobId: `job-${firm}`, jobTitle: `Job for ${firm}`, documentId: `doc-${firm}`, reference: `Q-${firm}`,
  documentVersion: 1, contentHash: "a".repeat(64), recipients: ["practice-customer@example.invalid"], sentAt: "2026-12-04T10:00:00.000Z", status: "simulated_delivery", practice: true });
const fetches = vi.fn(async (url: string, init?: RequestInit) => {
  expect(url.startsWith("/api/practice-sent?tenantId=")).toBe(true);
  return practiceSent(new Request(`https://practice.invalid${url}`, init));
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  vi.stubGlobal("fetch", fetches);
  stub.pair.mockResolvedValue(true);
  stub.auth.mockImplementation(async (_pool: unknown, token: string) => ({ context: { tenantId: token === FIRM_A ? TENANT_A : TENANT_B }, digest: `digest-${token}` }));
  stub.list.mockImplementation(async (_context: unknown, digest: string) => [row(digest.slice("digest-".length))]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function loadPage(cookie: string) {
  stub.cookie = cookie;
  const response = await session();
  expect(response.status).toBe(200);
  const view = sessionResponseV1.parse(await response.json());
  expect(view.pageSession).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  // The binding never reveals the session itself.
  expect(JSON.stringify(view)).not.toContain(cookie);
  return view.pageSession;
}
const tenantOf = (cookie: string) => cookie === FIRM_A ? TENANT_A : TENANT_B;

it("shows a page only its own firm's Sent rows", async () => {
  const pageA = await loadPage(FIRM_A);
  expect(await readPracticeSent(pageA, tenantOf(FIRM_A))).toEqual([row(FIRM_A)]);
});

it("refuses firm A's open page once firm B signs in in another tab, before any Sent row is read", async () => {
  const pageA = await loadPage(FIRM_A);
  stub.cookie = FIRM_B; // the other tab's sign-in replaces the browser's cookie
  expect(await readPracticeSent(pageA, tenantOf(FIRM_A))).toBe("changed");
  expect(stub.list).not.toHaveBeenCalled();
  // A page loaded under B reads B's rows, and only B's.
  const pageB = await loadPage(FIRM_B);
  expect(await readPracticeSent(pageB, tenantOf(FIRM_B))).toEqual([row(FIRM_B)]);
  expect(stub.list).toHaveBeenCalledTimes(1);
});

it("refuses a read with no binding or another firm's binding, and reads nothing", async () => {
  const pageB = await loadPage(FIRM_B);
  stub.cookie = FIRM_A;
  expect(await readPracticeSent(pageB, tenantOf(FIRM_B))).toBe("changed");
  for (const sent of [undefined, "", "x".repeat(43)]) {
    const response = await practiceSent(new Request(`https://practice.invalid/api/practice-sent?tenantId=${TENANT_A}`, sent === undefined ? {} : { headers: { "x-jobguard-page-session": sent } }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "SESSION_CHANGED" });
  }
  expect(stub.list).not.toHaveBeenCalled();
});

it("a page with no session binding does not ask for Sent at all", async () => {
  expect(await readPracticeSent(undefined, TENANT_A)).toBe("signed-out");
  expect(fetches).not.toHaveBeenCalled();
});

it("a signed-out browser is told it is signed out, not shown rows", async () => {
  const pageA = await loadPage(FIRM_A);
  stub.cookie = undefined;
  stub.auth.mockRejectedValue(new Error("UNAUTHENTICATED"));
  expect(await readPracticeSent(pageA, tenantOf(FIRM_A))).toBe("signed-out");
  expect(stub.list).not.toHaveBeenCalled();
});

it("a page asking for a workspace its session does not hold gets no rows", async () => {
  const pageA = await loadPage(FIRM_A);
  expect(await readPracticeSent(pageA, TENANT_B)).toBe("failed");
  expect(stub.list).not.toHaveBeenCalled();
});

it("SE-01: a hidden page clears its Sent rows and a page shown again reads again", () => {
  expect(sentVisibilityStep("hidden")).toBe("clear");
  expect(sentVisibilityStep("visible")).toBe("reread");
});

it("SE-01: pages and routes share one page-session header name", () => {
  expect(CLIENT_HEADER).toBe(PAGE_SESSION_HEADER);
  expect(CLIENT_HEADER).toBe("x-jobguard-page-session");
});
