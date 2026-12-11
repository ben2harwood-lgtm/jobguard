import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PriceBookError } from "@jobguard/db";

const { cookie, session, workspace, importRates, failure } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), workspace: vi.fn(), importRates: vi.fn(), failure: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, practiceFailure: failure, syntheticPool: () => "pool" }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { POST } from "./route";
import { BINDING_HEADER, sessionBinding } from "../shared";

const id = "11111111-1111-4111-8111-111111111111";
const allowed = "https://v2.jobguard.invalid";
const post = (body: unknown, headers: Record<string, string> = { origin: allowed, [BINDING_HEADER]: sessionBinding(id) }) =>
  new Request("http://127.0.0.1:3400/api/v2-backend/price-book/import", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const command = { version: "price-book-import.v1", importId: id,
  rates: [{ kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500, markupBasisPoints: 0 }] };
const stored = { rateId: id, revision: 1, kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500,
  markupBasisPoints: 0, retired: false, actorMembershipId: "22222222-2222-4222-8222-222222222222", recordedAt: "2026-12-08T10:00:00.000Z" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", allowed);
  vi.stubEnv("NODE_ENV", "production");
  cookie.mockReturnValue({ value: id });
  session.mockReturnValue(true);
  workspace.mockResolvedValue({ priceBook: { importRates } });
  importRates.mockResolvedValue([stored]);
  failure.mockReturnValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2-Q127 price list import route", () => {
  it("is not found outside V2 and refuses a signed-out caller, before the workspace is built", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await POST(post(command))).status).toBe(404);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    session.mockReturnValue(false);
    expect((await POST(post(command))).status).toBe(401);
    expect(workspace).not.toHaveBeenCalled();
  });

  it("refuses a foreign origin and a form another session loaded, before the workspace (rule 21)", async () => {
    for (const headers of [{}, { origin: "https://elsewhere.invalid" }]) expect((await POST(post(command, headers))).status).toBe(403);
    const other = sessionBinding("33333333-3333-4333-8333-333333333333");
    const switched = await POST(post(command, { origin: allowed, [BINDING_HEADER]: other }));
    expect(switched.status).toBe(409);
    expect(await switched.json()).toEqual({ code: "PRICE_BOOK_SESSION_CHANGED" });
    expect(workspace).not.toHaveBeenCalled();
  });

  it("adds the rows through the application and answers 201 without who recorded them", async () => {
    const response = await POST(post(command));
    expect(response.status).toBe(201);
    expect(importRates).toHaveBeenCalledWith(command);
    const { rates } = await response.json();
    expect(rates).toHaveLength(1);
    expect(rates[0]).not.toHaveProperty("actorMembershipId");
  });

  it("maps refusals to plain codes, a duplicate as a conflict", async () => {
    for (const [code, status, answer] of [["PRICE_BOOK_IMPORT_DUPLICATE", 409, "PRICE_BOOK_IMPORT_DUPLICATE"],
      ["PRICE_BOOK_INVALID", 400, "PRICE_BOOK_INVALID"], ["PRICE_BOOK_COMMAND_CONFLICT", 409, "PRICE_BOOK_COMMAND_CONFLICT"],
      ["PRICE_BOOK_EDITOR_REQUIRED", 403, "FORBIDDEN"]] as const) {
      importRates.mockRejectedValueOnce(new PriceBookError(code));
      const response = await POST(post(command));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ code: answer });
    }
    expect((await POST(post("{not json"))).status).toBe(400);
    importRates.mockRejectedValueOnce(new Error("database down"));
    expect((await POST(post(command))).status).toBe(503);
  });
});
