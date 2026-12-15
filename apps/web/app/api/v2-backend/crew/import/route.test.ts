import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrewAvailabilityError, CrewImportError } from "@jobguard/db";

const { cookie, session, pair, workspace, recordAvailability, previewImport, confirmImport } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), pair: vi.fn(), workspace: vi.fn(), recordAvailability: vi.fn(),
  previewImport: vi.fn(), confirmImport: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, syntheticPool: () => ({}),
  practiceFailure: () => null }));
vi.mock("../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: pair }));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { POST as importCrew } from "./route";
import { pageSessionBinding } from "../../../../lib/page-session";
import { POST as setAvailability } from "../availability/route";

const id = "11111111-1111-4111-8111-111111111111";
const allowed = "https://v2.jobguard.invalid";
const bound = { origin: allowed, "x-jobguard-page-session": pageSessionBinding(id) };
const post = (body: unknown, headers: Record<string, string> = bound) =>
  new Request("http://127.0.0.1:3400/api/v2-backend/crew/import",
    { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const preview = { version: "crew-import-preview.v1", text: "Sam,Tiler,07700900123" };
const confirm = { version: "crew-import.v1", commandId: id, text: "Sam,Tiler,07700900123" };
const days = { version: "crew-availability.v1", commandId: id, crewId: id, expectedRevision: 0, workingDays: [1, 2],
  daysOff: ["2027-01-04"] };

beforeEach(() => {
  vi.clearAllMocks();
  cookie.mockReturnValue({ value: id });
  session.mockReturnValue(true);
  pair.mockResolvedValue(false);
  workspace.mockResolvedValue({ crewContacts: { recordAvailability, previewImport, confirmImport } });
  previewImport.mockResolvedValue({ version: "crew-import-result.v1", confirmed: false, rows: [] });
  confirmImport.mockResolvedValue({ version: "crew-import-result.v1", confirmed: true, rows: [] });
  recordAvailability.mockResolvedValue({ crewId: id, revision: 1 });
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", allowed);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2-DF-3 crew import and availability routes", () => {
  it("are not found outside V2 and refuse a foreign origin, a missing session or a bad body", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "");
    expect((await importCrew(post(preview))).status).toBe(404);
    expect((await setAvailability(post(days))).status).toBe(404);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    for (const route of [importCrew, setAvailability]) {
      expect((await route(post(preview, { origin: "https://other.invalid" }))).status).toBe(403);
      session.mockReturnValueOnce(false);
      expect((await route(post(preview))).status).toBe(401);
      expect((await route(post("{"))).status).toBe(400);
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("previews without confirming, and confirms only a crew-import.v1 body", async () => {
    const shown = await importCrew(post(preview));
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(previewImport).toHaveBeenCalledWith(preview);
    expect(confirmImport).not.toHaveBeenCalled();
    expect((await importCrew(post(confirm))).status).toBe(201);
    expect(confirmImport).toHaveBeenCalledWith(confirm);
  });

  it("H1 CX-2: refuses a check or an add from a page another session loaded, before the workspace", async () => {
    const otherTab = pageSessionBinding("33333333-3333-4333-8333-333333333333");
    for (const body of [preview, confirm]) {
      for (const headers of [{ origin: allowed }, { origin: allowed, "x-jobguard-page-session": otherTab },
        { origin: allowed, "x-jobguard-page-session": "" }]) {
        const response = await importCrew(post(body, headers));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ code: "CREW_IMPORT_SESSION_CHANGED" });
      }
    }
    // Firm A's page checked the list, then firm B signed in another tab: the add sends A's binding with B's cookie.
    cookie.mockReturnValue({ value: "33333333-3333-4333-8333-333333333333" });
    expect((await importCrew(post(confirm))).status).toBe(409);
    expect(workspace).not.toHaveBeenCalled();
    expect(previewImport).not.toHaveBeenCalled();
    expect(confirmImport).not.toHaveBeenCalled();
  });

  it("records availability unchanged and keeps its codes", async () => {
    expect((await setAvailability(post(days))).status).toBe(201);
    expect(recordAvailability).toHaveBeenCalledWith(days);
    for (const [code, status, shown] of [["CREW_AVAILABILITY_INVALID", 400, "CREW_AVAILABILITY_INVALID"],
      ["CREW_AVAILABILITY_VERSION_CONFLICT", 409, "CREW_AVAILABILITY_VERSION_CONFLICT"],
      ["CREW_AVAILABILITY_CREW_NOT_FOUND", 404, "CREW_AVAILABILITY_CREW_NOT_FOUND"],
      ["CREW_AVAILABILITY_EDITOR_REQUIRED", 403, "FORBIDDEN"]] as const) {
      recordAvailability.mockRejectedValueOnce(new CrewAvailabilityError(code));
      const response = await setAvailability(post(days));
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(shown);
    }
    for (const [code, status] of [["CREW_IMPORT_TOO_MANY_ROWS", 400], ["CREW_IMPORT_COMMAND_CONFLICT", 409],
      ["IDEMPOTENCY_CONFLICT", 409]] as const) {
      confirmImport.mockRejectedValueOnce(new CrewImportError(code));
      const response = await importCrew(post(confirm));
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(code);
    }
    confirmImport.mockRejectedValueOnce(new Error("down"));
    expect((await (await importCrew(post(confirm))).json()).code).toBe("CREW_IMPORT_UNAVAILABLE");
  });
});
