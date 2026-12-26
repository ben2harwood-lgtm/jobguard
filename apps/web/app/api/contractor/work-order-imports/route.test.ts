import { beforeEach, describe, expect, it, vi } from "vitest";
const { overview } = vi.hoisted(() => ({ overview: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/workspace-server", () => ({ workspaceApplication: async () => ({ workOrders: { overview } }) }));
vi.mock("../origin", () => ({ isTrustedBrowserOrigin: () => false }));
import { WorkOrderError } from "@jobguard/core";
import { GET } from "./route";

const get = (query = "") => GET(new Request(`http://localhost/api/contractor/work-order-imports${query}`));
beforeEach(() => { overview.mockReset().mockResolvedValue({ ok: true }); });

describe("DB-E15 register search route", () => {
  it("reads the latest orders without a query, and passes a search and page on", async () => {
    expect((await get()).status).toBe(200); expect(overview).toHaveBeenLastCalledWith(undefined);
    await get("?q=WO%2025%25&page=3"); expect(overview).toHaveBeenLastCalledWith({ q: "WO 25%", page: 3 });
  });
  it("hands anything unusual to the schema unchanged, so it is refused there and never quietly ignored", async () => {
    for (const [query, passed] of [["?page=0", { page: "0" }], ["?page=1e3", { page: "1e3" }], ["?q=a&q=b", { q: ["a", "b"] }], ["?tenantId=x", { tenantId: "x" }]] as const) {
      await get(query); expect(overview, query).toHaveBeenLastCalledWith(passed);
    }
    overview.mockRejectedValue(new WorkOrderError("INVALID_COMMAND"));
    const refused = await get("?page=0");
    expect(refused.status).toBe(422); expect(await refused.json()).toMatchObject({ code: "INVALID_COMMAND" });
  });
});
