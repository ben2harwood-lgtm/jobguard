import { expect, it, vi } from "vitest";
import { pageSessionBinding } from "../../../../lib/page-session";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { GET, POST } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "current" }) }) }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: vi.fn() }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: () => true, practiceFailure: () => null }));

it("refuses a queued extra from an earlier page session before opening the workspace", async () => {
  const response = await POST(new Request("https://fictional.invalid/api/jobs/job/variations", {
    method: "POST", headers: { "x-jobguard-page-session": pageSessionBinding("earlier") }, body: "{}",
  }), { params: Promise.resolve({ id: "job" }) });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "SESSION_CHANGED" });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(workspaceApplication).not.toHaveBeenCalled();
});

async function failedRequest(method: "GET" | "POST", error: unknown) {
  const fail = vi.fn().mockRejectedValue(error);
  vi.mocked(workspaceApplication).mockResolvedValueOnce({
    variation: { get: fail, command: fail },
  } as unknown as Awaited<ReturnType<typeof workspaceApplication>>);
  const request = new Request("https://fictional.invalid/api/jobs/job/variations", {
    method, ...(method === "POST" ? { body: "{}" } : {}),
  });
  return (method === "GET" ? GET : POST)(request, { params: Promise.resolve({ id: "job" }) });
}

it.each(["GET", "POST"] as const)("%s hides infrastructure errors and allows retry", async method => {
  for (const error of [new Error("connection lost at private-host"), new Error("ECONNRESET"), "unexpected"]) {
    const response = await failedRequest(method, error);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "DATABASE_UNAVAILABLE" });
  }
});

it.each([
  ["INVALID_VARIATION_COMMAND", 400],
  ["VARIATION_COMMAND_CONFLICT", 400],
  ["EXACT_CURRENT_PRICED_REVISION_REQUIRED", 409],
] as const)("keeps the refusal for %s", async (code, status) => {
  const response = await failedRequest("POST", new Error(code));
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code });
});
