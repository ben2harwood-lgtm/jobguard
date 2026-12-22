import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccessError } from "@jobguard/db";

const { cookie, session, pair, workspace, readFirm } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), pair: vi.fn(), workspace: vi.fn(), readFirm: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, syntheticPool: () => ({}),
  practiceFailure: (error: unknown) => error instanceof PracticeAccessError
    ? Response.json({ code: error.code }, { status: error.code === "UNAUTHENTICATED" ? 401 : 403 }) : null }));
vi.mock("../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: pair }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { pageSessionBinding } from "../../../../lib/page-session";
import { GET } from "./route";

const sessionId = "11111111-1111-4111-8111-111111111111";
const request = (headers: Record<string, string> = {}) => new Request("http://localhost/api/v2-backend/crew/clashes", { headers });
const body = { version: "v2-firm-clashes.v1", from: "2026-12-21", until: "2027-02-14", unchecked: [], uncheckedCount: 0, clashes: [{ crewId: sessionId, crewName: "Lee Fictional",
  date: "2026-12-22", jobs: [{ id: "a", title: "Bathroom" }, { id: "b", title: "Loft" }] }] };

beforeEach(() => {
  vi.clearAllMocks();
  cookie.mockReturnValue({ value: sessionId });
  session.mockReturnValue(true);
  pair.mockResolvedValue(false);
  workspace.mockResolvedValue({ planClashes: { readFirm } });
  readFirm.mockResolvedValue(body);
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("DB-C12a firm clashes route", () => {
  it("returns the firm's double bookings, uncached, and takes nothing from the request", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(body);
    expect(readFirm).toHaveBeenCalledWith();
  });

  it("reads nothing outside V2, signed out, unpaired, or for a page loaded under another session", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await GET(request())).status).toBe(404);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    session.mockReturnValue(false);
    expect((await GET(request())).status).toBe(401);
    session.mockReturnValue(true);
    pair.mockRejectedValueOnce(new PracticeAccessError("NOT_FOUND"));
    expect((await GET(request())).status).toBe(403);
    const other = pageSessionBinding("22222222-2222-4222-8222-222222222222");
    expect((await GET(request({ "x-jobguard-page-session": other }))).status).toBe(409);
    expect(workspace).not.toHaveBeenCalled();
    expect((await GET(request({ "x-jobguard-page-session": pageSessionBinding(sessionId) }))).status).toBe(200);
  });

  it("says the check is unavailable, never that there are no clashes, when the read fails", async () => {
    readFirm.mockRejectedValue(new Error("database down"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "CREW_CLASHES_UNAVAILABLE" });
  });
});
