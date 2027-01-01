import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ read: vi.fn(), set: vi.fn(), session: undefined as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => name === "jg_session" && state.session ? { value: state.session } : undefined }) }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: async () => ({ paymentSchedule: state }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ practiceFailure: () => null }));
import { GET, POST } from "./route";
import { sessionBinding } from "../../../v2-backend/price-book/shared";
const context = { params: Promise.resolve({ id: "job" }) };
beforeEach(() => { vi.resetAllMocks(); state.session = undefined; });
it.each(["read", "set"] as const)("returns an uncached JSON code for unexpected %s failures", async method => {
  state[method].mockRejectedValue(new Error("private database diagnostics"));
  const request = new Request("https://fictional.invalid", { method: "POST", body: "{}" });
  const response = await (method === "read" ? GET : POST)(request, context);
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ code: "DATABASE_UNAVAILABLE" });
});
it("preserves typed schedule conflicts", async () => {
  state.set.mockRejectedValue(new Error("SCHEDULE_STALE"));
  const response = await POST(new Request("https://fictional.invalid", { method: "POST", body: "{}" }), context);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "SCHEDULE_STALE" });
});
it.each([["STAGE_NOT_DUE", 409], ["STAGE_DRAFT_LIVE", 409], ["STAGE_DRAFT_NOT_FOUND", 409], ["STAGE_DRAFT_COMMAND_CONFLICT", 409],
  ["SCHEDULE_INVALID", 400]] as const)("K5B-1 maps the stage draft code %s to %i", async (code, status) => {
  state.set.mockRejectedValue(new Error(code));
  const response = await POST(new Request("https://fictional.invalid", { method: "POST",
    body: JSON.stringify({ version: "v2-stage-draft-command.v1" }) }), context);
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ code });
});
it("Q147 outside review (V6): the read names the session it was answered for, as the firm defaults read does", async () => {
  state.read.mockResolvedValue({ quoteRevisionId: "rev", schedule: null });
  state.session = "fictional-session";
  const named = await GET(new Request("https://fictional.invalid"), context);
  expect(await named.json()).toEqual({ quoteRevisionId: "rev", schedule: null, session: sessionBinding("fictional-session") });
  state.session = undefined;
  const unnamed = await GET(new Request("https://fictional.invalid"), context);
  expect(await unnamed.json()).toEqual({ quoteRevisionId: "rev", schedule: null });
});

it("answers a read before the quote is accepted plainly, and still refuses a save against it", async () => {
  state.read.mockRejectedValue(new Error("SCHEDULE_ACCEPTANCE_REQUIRED"));
  state.set.mockRejectedValue(new Error("SCHEDULE_ACCEPTANCE_REQUIRED"));
  const request = new Request("https://fictional.invalid", { method: "POST", body: "{}" });
  const read = await GET(request, context);
  expect([read.status, read.headers.get("cache-control"), await read.json()]).toEqual([200, "no-store", { code: "SCHEDULE_ACCEPTANCE_REQUIRED" }]);
  const save = await POST(request, context);
  expect([save.status, await save.json()]).toEqual([400, { code: "SCHEDULE_ACCEPTANCE_REQUIRED" }]);
  state.read.mockRejectedValue(new Error("SCHEDULE_RECONCILE_CONFLICT"));
  expect((await GET(request, context)).status).toBe(409);
});
