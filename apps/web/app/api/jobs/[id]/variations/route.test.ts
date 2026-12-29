import { expect, it, vi } from "vitest";
import { pageSessionBinding } from "../../../../lib/page-session";
import { workspaceApplication } from "../../../../lib/workspace-server";
import { POST } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "current" }) }) }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: vi.fn() }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: () => true }));

it("refuses a queued extra from an earlier page session before opening the workspace", async () => {
  const response = await POST(new Request("https://fictional.invalid/api/jobs/job/variations", {
    method: "POST", headers: { "x-jobguard-page-session": pageSessionBinding("earlier") }, body: "{}",
  }), { params: Promise.resolve({ id: "job" }) });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "SESSION_CHANGED" });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(workspaceApplication).not.toHaveBeenCalled();
});
