import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookie, session, workspace, price, failure } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), workspace: vi.fn(), price: vi.fn(), failure: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, practiceFailure: failure }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { POST } from "./route";

const lines = [{ description: "Fit double sockets", unit: "each", trade: "Electrics", unitPricePence: null }];
const request = (body: unknown) => new Request("https://fictional.invalid/api/v2-backend/price-book/price",
  { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const priced = [{ source: "price_book", unitPricePence: 6_500, rate: { rateId: "11111111-1111-4111-8111-111111111111", revision: 1, name: "Double socket" } }];

beforeEach(() => {
  vi.clearAllMocks();
  cookie.mockReturnValue({ value: "session" });
  session.mockReturnValue(true);
  workspace.mockResolvedValue({ priceBook: { price } });
  price.mockResolvedValue(priced);
  failure.mockReturnValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2 price-book price route", () => {
  it("is not found outside V2 and reads nothing", async () => {
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", value);
      expect((await POST(request({ version: "price-book-price.v1", lines }))).status).toBe(404);
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("needs a signed-in session", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    session.mockReturnValue(false);
    expect((await POST(request({ version: "price-book-price.v1", lines }))).status).toBe(401);
    expect(price).not.toHaveBeenCalled();
  });

  it("refuses a body that is not the versioned line list", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    for (const body of [null, {}, { version: "price-book-price.v2", lines }, { version: "price-book-price.v1", lines: [] },
      { version: "price-book-price.v1", lines: [{ ...lines[0], extra: true }] }, { version: "price-book-price.v1", lines, more: 1 }]) {
      const response = await POST(request(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "PRICE_BOOK_INVALID" });
    }
    expect(price).not.toHaveBeenCalled();
  });

  it("returns the firm's prices for the lines, uncached", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const response = await POST(request({ version: "price-book-price.v1", lines }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ version: "price-book-price.v1", lines: priced });
    expect(price).toHaveBeenCalledWith(lines);
  });

  it("passes each line's quantity through, so a spoken count is checked against it (Q93)", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const counted = [{ ...lines[0], description: "Fit 3 panel doors", quantity: "1" }, { ...lines[0], quantity: null }];
    expect((await POST(request({ version: "price-book-price.v1", lines: counted }))).status).toBe(200);
    expect(price).toHaveBeenCalledWith(counted);
  });

  it("maps a practice refusal, and hides any other failure", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    price.mockRejectedValueOnce(new Error("boom"));
    expect((await POST(request({ version: "price-book-price.v1", lines }))).status).toBe(503);
    failure.mockReturnValueOnce(new Response(null, { status: 403 }));
    price.mockRejectedValueOnce(new Error("refused"));
    expect((await POST(request({ version: "price-book-price.v1", lines }))).status).toBe(403);
  });
});
