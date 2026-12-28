import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountsExportError, PracticeAccessError } from "@jobguard/db";

const { cookie, session, pair, workspace, exportFile } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), pair: vi.fn(), workspace: vi.fn(), exportFile: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../lib/synthetic-server", async () => {
  return { hasSyntheticSession: session, syntheticPool: () => ({}),
    practiceFailure: (error: unknown) => error instanceof PracticeAccessError
      ? Response.json({ code: error.code }, { status: error.code === "UNAUTHENTICATED" ? 401 : 403 }) : null };
});
vi.mock("../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: pair }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { GET } from "./route";

const sessionId = "11111111-1111-4111-8111-111111111111";
const url = "http://127.0.0.1:3400/api/v2-backend/accounts/export?kind=invoices&format=xero&from=2026-11-01&to=2026-11-30";

beforeEach(() => {
  vi.clearAllMocks();
  cookie.mockReturnValue({ value: sessionId });
  session.mockReturnValue(true);
  pair.mockResolvedValue(false);
  workspace.mockResolvedValue({ accountsExport: { export: exportFile } });
  exportFile.mockResolvedValue({ fileName: "jobguard-invoices-xero-2026-11-01-to-2026-11-30.csv", csv: '"*ContactName"\r\n', rowCount: 0,
    leftOut: [{ kind: "credit_note", number: "CN-1\r\nX: y", date: "2026-11-20", netPence: "-100" }] });
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2-DF-11 accounts export route", () => {
  it("passes the query unchanged and returns the CSV as a download that is never cached", async () => {
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(exportFile).toHaveBeenCalledWith({ version: "accounts-export-query.v1", kind: "invoices", format: "xero", from: "2026-11-01", to: "2026-11-30" });
    expect(pair).toHaveBeenCalledWith({}, sessionId);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="jobguard-invoices-xero-2026-11-01-to-2026-11-30.csv"');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-row-count")).toBe("0");
    // Typed numbers can't break the header: the list is encoded, and reads back whole.
    expect(JSON.parse(decodeURIComponent(response.headers.get("x-left-out")!))).toEqual(
      [{ kind: "credit_note", number: "CN-1\r\nX: y", date: "2026-11-20", netPence: "-100" }]);
    expect(await response.text()).toBe('"*ContactName"\r\n');
  });
  it("is not found off V2, and refuses a signed-out request before reading anything", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await GET(new Request(url))).status).toBe(404);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    session.mockReturnValue(false);
    const response = await GET(new Request(url));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: "UNAUTHENTICATED" });
    expect(exportFile).not.toHaveBeenCalled();
  });
  it("refuses a broken pairing before reading anything", async () => {
    pair.mockRejectedValue(new PracticeAccessError("UNAUTHENTICATED"));
    expect((await GET(new Request(url))).status).toBe(401);
    expect(exportFile).not.toHaveBeenCalled();
  });
  it("gives each refusal its own code, as JSON and never as a file", async () => {
    for (const [code, status, shown] of [["ACCOUNTS_EXPORT_INVALID", 400, "ACCOUNTS_EXPORT_INVALID"],
      ["ACCOUNTS_EXPORT_TOO_MANY_ROWS", 400, "ACCOUNTS_EXPORT_TOO_MANY_ROWS"], ["ACCOUNTS_EXPORT_BUILDER_REQUIRED", 403, "FORBIDDEN"]] as const) {
      exportFile.mockRejectedValueOnce(new AccountsExportError(code));
      const response = await GET(new Request(url));
      expect(response.status).toBe(status);
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(await response.json()).toEqual({ code: shown });
    }
    exportFile.mockRejectedValueOnce(new AccountsExportError("ACCOUNTS_EXPORT_TOO_MANY_ROWS", 100));
    expect(await (await GET(new Request(url))).json()).toEqual({ code: "ACCOUNTS_EXPORT_TOO_MANY_ROWS", limit: 100 });
    exportFile.mockRejectedValueOnce(new Error("database down"));
    expect(await (await GET(new Request(url))).json()).toEqual({ code: "ACCOUNTS_EXPORT_UNAVAILABLE" });
  });
});
