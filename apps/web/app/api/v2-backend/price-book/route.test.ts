import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PriceBookError } from "@jobguard/db";

const { cookie, session, workspace, list, confirm, record, price, failure, pair } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), workspace: vi.fn(), list: vi.fn(), confirm: vi.fn(), record: vi.fn(), price: vi.fn(), failure: vi.fn(), pair: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, practiceFailure: failure, syntheticPool: () => "pool" }));
vi.mock("../../../lib/linked-practice-entry", () => ({ enforcePracticePair: pair }));
vi.mock("../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { GET, POST } from "./route";
import { POST as PRICE } from "./price/route";
import { BINDING_HEADER, sessionBinding } from "./shared";

const id = "11111111-1111-4111-8111-111111111111";
const allowed = "https://v2.jobguard.invalid";
const internal = "http://127.0.0.1:3400/api/v2-backend/price-book";
const post = (path: string, body: unknown, headers: Record<string, string> = { origin: allowed, [BINDING_HEADER]: sessionBinding(id) }) => new Request(`${internal}${path}`,
  { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const command = { version: "price-book-rate.v1", commandId: id, rateId: id, expectedRevision: 0, kind: "item",
  name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500 };
const stored = { rateId: id, revision: 1, kind: "item", name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6500,
  markupBasisPoints: 0, retired: false, actorMembershipId: "22222222-2222-4222-8222-222222222222", recordedAt: "2026-11-30T10:00:00.000Z" };
const line = { description: "Fit six double sockets", unit: "each", trade: "Electrics", unitPricePence: null, quantity: "6" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", allowed);
  vi.stubEnv("NODE_ENV", "production");
  cookie.mockReturnValue({ value: id });
  session.mockReturnValue(true);
  workspace.mockResolvedValue({ priceBook: { list, confirm, record, price } });
  confirm.mockResolvedValue(true);
  list.mockResolvedValue([stored]);
  record.mockResolvedValue(stored);
  price.mockResolvedValue([{ source: "price_book", unitPricePence: 6500, rate: { rateId: id, revision: 1, name: "Double socket" } }]);
  failure.mockReturnValue(null);
  pair.mockResolvedValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2-Q92-UI price book routes", () => {
  it("are not found outside V2, and build no workspace", async () => {
    for (const value of ["", "0", "true", " 1"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", value);
      expect((await GET(new Request("http://localhost/"))).status).toBe(404);
      expect((await POST(post("", command))).status).toBe(404);
      expect((await PRICE(post("/price", { version: "price-book-check.v1", lines: [line] }))).status).toBe(404);
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("refuse a signed-out caller before the workspace is built (SX)", async () => {
    session.mockReturnValue(false);
    for (const response of [await GET(new Request("http://localhost/")), await POST(post("", command)), await PRICE(post("/price", { version: "price-book-check.v1", lines: [line] }))]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: "UNAUTHENTICATED" });
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("lists the firm's current prices with the V2 query and never returns who recorded them", async () => {
    const response = await GET(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(list).toHaveBeenCalledWith({ version: "price-book-query.v1" });
    const { rates, session: binding, canEdit } = await response.json();
    expect(rates).toEqual([{ ...stored, actorMembershipId: undefined }].map(({ actorMembershipId: _a, ...rate }) => rate));
    // A one-way digest names the session; the cookie itself is never echoed.
    expect(binding).toBe(sessionBinding(id));
    expect(binding).not.toContain(id);
    expect(canEdit).toBe(true);
    expect(pair).toHaveBeenCalledWith("pool", id);
    pair.mockResolvedValueOnce(false);
    expect((await (await GET(new Request("http://localhost/"))).json()).canEdit).toBe(false);
  });

  it("H1 PB-02: the session check answers with the session alone and never reads the book", async () => {
    const response = await GET(new Request(`${internal}?purpose=session`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ session: sessionBinding(id), canEdit: true });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  });

  it("H1 PB-02: a session check for a session that has gone is refused like the list", async () => {
    confirm.mockRejectedValueOnce(new Error("gone"));
    failure.mockReturnValueOnce(Response.json({ code: "UNAUTHENTICATED" }, { status: 401 }));
    const response = await GET(new Request(`${internal}?purpose=session`));
    expect([response.status, await response.json()]).toEqual([401, { code: "UNAUTHENTICATED" }]);
    expect(list).not.toHaveBeenCalled();
  });

  it("refuses a save from a form another session loaded, so a two-tab account switch never writes into the other firm", async () => {
    const other = "33333333-3333-4333-8333-333333333333";
    for (const sent of [undefined, "", sessionBinding(other), sessionBinding(id).slice(1), `${sessionBinding(id)}x`]) {
      const headers: Record<string, string> = { origin: allowed };
      if (sent !== undefined) headers[BINDING_HEADER] = sent;
      const response = await POST(post("", command, headers));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: "PRICE_BOOK_SESSION_CHANGED" });
    }
    // The tab loaded as one session, then the cookie became another firm's: neither a save nor a price check goes through.
    cookie.mockReturnValue({ value: other });
    expect((await POST(post("", command))).status).toBe(409);
    const checked = await PRICE(post("/price", { version: "price-book-check.v1", lines: [line] }));
    expect(checked.status).toBe(409);
    expect(await checked.json()).toEqual({ code: "PRICE_BOOK_SESSION_CHANGED" });
    expect(price).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses writes and price checks without a configured origin, before the workspace (rule 21)", async () => {
    for (const headers of [{}, { origin: "https://elsewhere.invalid" }, { origin: "null" }]) {
      expect((await POST(post("", command, headers))).status).toBe(403);
      expect((await PRICE(post("/price", { version: "price-book-check.v1", lines: [line] }, headers))).status).toBe(403);
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("records a rate through the application and answers 201 without the actor", async () => {
    const response = await POST(post("", command));
    expect(response.status).toBe(201);
    expect(record).toHaveBeenCalledWith(command);
    expect(await response.json()).not.toHaveProperty("actorMembershipId");
  });

  it("maps price book refusals to plain codes", async () => {
    const cases: [PriceBookError["code"], number, string][] = [["PRICE_BOOK_INVALID", 400, "PRICE_BOOK_INVALID"],
      ["PRICE_BOOK_VERSION_CONFLICT", 409, "PRICE_BOOK_VERSION_CONFLICT"], ["PRICE_BOOK_COMMAND_CONFLICT", 409, "PRICE_BOOK_COMMAND_CONFLICT"],
      ["PRICE_BOOK_EDITOR_REQUIRED", 403, "FORBIDDEN"]];
    for (const [code, status, answer] of cases) {
      record.mockRejectedValueOnce(new PriceBookError(code));
      const response = await POST(post("", command));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ code: answer });
    }
    expect((await POST(post("", "{not json"))).status).toBe(400);
    record.mockRejectedValueOnce(new Error("database down"));
    expect((await POST(post("", command))).status).toBe(503);
  });

  it("prices lines from the book without saving anything, and refuses a loose body", async () => {
    const response = await PRICE(post("/price", { version: "price-book-check.v1", lines: [line] }));
    expect(response.status).toBe(200);
    expect(price).toHaveBeenCalledWith([line]);
    expect((await response.json()).lines[0]).toMatchObject({ source: "price_book", unitPricePence: 6500 });
    expect(record).not.toHaveBeenCalled();
    for (const body of [{ lines: [line] }, { version: "price-book-check.v1", lines: [] },
      { version: "price-book-check.v1", lines: [{ ...line, trade: "Wizardry" }] },
      { version: "price-book-check.v1", lines: [{ ...line, extra: 1 }] },
      // The checker always says the line's quantity (null when it has none), as the quote fill does.
      { version: "price-book-check.v1", lines: [{ description: line.description, unit: line.unit, trade: line.trade, unitPricePence: null }] }]) {
      expect((await PRICE(post("/price", body))).status).toBe(400);
    }
    expect(price).toHaveBeenCalledTimes(1);
  });
});
