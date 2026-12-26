// PILOT-EDGE-1 (22 Dec 2026 anonymous route probe): these routes checked a caller's input before its session, so a
// caller with no session got 400 or 409 (an answer about the input) instead of a sign-in refusal.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({ cookie: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: stub.cookie }) }));

const id = "11111111-1111-4111-8111-111111111111";
const origin = "https://fictional.invalid";
// Typed loosely on purpose: each route declares its own params shape.
const ctx = <T extends Record<string, string>>(values: T) => ({ params: Promise.resolve(values) }) as never;
const post = (body = "{}") => new Request(`${origin}/api/x`, { method: "POST", body, headers: { origin, "content-type": "application/json" } });
const get = (query = "") => new Request(`${origin}/api/x${query}`);

beforeEach(() => { stub.cookie.mockReturnValue(undefined); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("AUTH_ALLOWED_ORIGIN", origin); });
afterEach(() => { vi.unstubAllEnvs(); });

const routes: [string, () => Promise<Response>][] = [
  ["GET accounting export, no view", async () => (await import("../accounting-exports/[sourceId]/route.js")).GET(get(), ctx({ sourceId: id }))],
  ["POST dunning, unknown operation", async () => (await import("../jobs/[id]/dunning/[operation]/route.js")).POST(post(), ctx({ id, operation: id }))],
  ["GET supplier lines", async () => (await import("../jobs/[id]/supplier-lines/route.js")).GET(get(), ctx({ id }))],
  ["POST supplier lines", async () => (await import("../jobs/[id]/supplier-lines/route.js")).POST(post(), ctx({ id }))],
  ["GET small builder demo, unknown operation", async () => (await import("../small-builder-demo/[operation]/route.js")).GET(get(), ctx({ operation: id }))],
  ["POST small builder demo, unknown operation", async () => (await import("../small-builder-demo/[operation]/route.js")).POST(post(), ctx({ operation: id }))],
  ["POST subscription command, bad body", async () => (await import("../subscriptions/commands/route.js")).POST(post())],
  ["POST contractor statement", async () => (await import("../contractor/statements/[action]/route.js")).POST(post(), ctx({ action: id }))],
];

it.each(routes)("%s with no session is refused as signed out, before the input is looked at", async (_name, call) => {
  let response: Response;
  try { response = await call(); } catch (error) { throw new Error(`threw instead of answering: ${String(error)}`); }
  expect(response.status, await response.clone().text()).toBe(401);
}, 30_000);

// Not a PILOT-EDGE fix: this route already refuses on v2/main (404 outside the local V2 stack, before it reads the
// session or the body). Kept as a guard so it stays a refusal and never reads input for a signed-out caller.
it("POST measurements with no session stays refused before the input is looked at (guard; already passes on v2/main)", async () => {
  const response = await (await import("../v2-backend/jobs/[id]/measurements/route.js")).POST(post(), ctx({ id }));
  expect([401, 404], `status ${response.status}: ${await response.clone().text()}`).toContain(response.status);
}, 30_000);
