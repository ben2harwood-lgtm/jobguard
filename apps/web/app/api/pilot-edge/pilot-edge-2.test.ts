// PILOT-EDGE-2 (22 Dec 2026 anonymous route probe): outside the synthetic demo, Enterprise routes built on the
// workspace answered a caller with no session with an empty 500 instead of a refusal.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({ cookie: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: stub.cookie }) }));

const id = "11111111-1111-4111-8111-111111111111";
// Typed loosely on purpose: each route declares its own params shape.
const params = (extra: Record<string, string> = {}) => ({ params: Promise.resolve({ id, ...extra }) }) as never;
const post = () => new Request(`https://fictional.invalid/api/x`, { method: "POST", body: "{}", headers: { origin: "https://fictional.invalid", "content-type": "application/json" } });
const get = () => new Request(`https://fictional.invalid/api/x`);

beforeEach(() => { stub.cookie.mockReturnValue(undefined); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("AUTH_ALLOWED_ORIGIN", "https://fictional.invalid"); });
afterEach(() => { vi.unstubAllEnvs(); });

const routes: [string, () => Promise<Response>][] = [
  ["GET stock", async () => (await import("../jobs/[id]/stock/route.js")).GET(get(), params())],
  ["GET recovery follow-ups", async () => (await import("../recovery-cases/[id]/follow-ups/route.js")).GET(get(), params())],
  ["POST recovery follow-ups", async () => (await import("../recovery-cases/[id]/follow-ups/route.js")).POST(post(), params())],
  ["POST follow-up command", async () => (await import("../recovery-cases/[id]/follow-ups/[followUpId]/commands/route.js")).POST(post(), params({ followUpId: id }))],
  ["GET recovery messages", async () => (await import("../recovery-cases/[id]/messages/route.js")).GET(get(), params())],
  ["POST recovery messages", async () => (await import("../recovery-cases/[id]/messages/route.js")).POST(post(), params())],
  ["POST message command", async () => (await import("../recovery-cases/[id]/messages/[messageId]/commands/route.js")).POST(post(), params({ messageId: id }))],
  ["GET evidence packs", async () => (await import("../recovery-cases/[id]/evidence-packs/route.js")).GET(get(), params())],
  ["POST evidence packs", async () => (await import("../recovery-cases/[id]/evidence-packs/route.js")).POST(post(), params())],
  ["POST attachment approval", async () => (await import("../recovery-cases/[id]/evidence-packs/[packId]/attachment-approval/route.js")).POST(post(), params({ packId: id }))],
  ["GET evidence pack download", async () => (await import("../recovery-cases/[id]/evidence-packs/[packId]/download/route.js")).GET(get(), params({ packId: id }))],
  ["GET evidence pack inspect", async () => (await import("../recovery-cases/[id]/evidence-packs/[packId]/inspect/route.js")).GET(get(), params({ packId: id }))],
];

it.each(routes)("%s with no session outside the demo is a 401 refusal, not an empty 500", async (_name, call) => {
  let response: Response;
  try { response = await call(); } catch (error) { throw new Error(`threw instead of answering: ${String(error)}`); }
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ code: "UNAUTHENTICATED" });
}, 30_000);
