import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "@jobguard/api/identity";
import { CrewContactError, PracticeAccessError } from "@jobguard/db";

const { cookie, session, pair, workspace, list, record, listAvailability } = vi.hoisted(() => ({
  cookie: vi.fn(), session: vi.fn(), pair: vi.fn(), workspace: vi.fn(), list: vi.fn(), record: vi.fn(),
  listAvailability: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../lib/synthetic-server", async () => {
  return { hasSyntheticSession: session, syntheticPool: () => ({}),
    practiceFailure: (error: unknown) => error instanceof PracticeAccessError
      ? Response.json({ code: error.code }, { status: error.code === "UNAUTHENTICATED" ? 401 : 403 }) : null };
});
vi.mock("../../../lib/linked-practice-entry", () => ({ enforcePracticePair: pair }));
vi.mock("../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { GET, POST } from "./route";
import { pageSessionBinding } from "../../../lib/page-session";

const sessionId = "11111111-1111-4111-8111-111111111111";
const allowed = "https://v2.jobguard.invalid";
const internal = "http://127.0.0.1:3400/api/v2-backend/crew";
// Every crew screen sends its page's binding (CREW-PS); these requests are the page's own unless a test says otherwise.
const own = () => ({ "x-jobguard-page-session": pageSessionBinding(sessionId) });
const get = () => new Request("http://localhost/", { headers: own() });
const post = (body: unknown, headers: Record<string, string> = { origin: allowed, ...own() }) => new Request(internal,
  { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const command = { version: "crew-contact.v1", commandId: sessionId, crewId: sessionId, expectedRevision: 0,
  displayName: "Jordan Fictional", trade: "Electrician", phone: "07700900123", email: null };

beforeEach(() => {
  vi.clearAllMocks();
  cookie.mockReturnValue({ value: sessionId });
  session.mockReturnValue(true);
  pair.mockResolvedValue(false);
  workspace.mockResolvedValue({ crewContacts: { list, record, listAvailability } });
  list.mockResolvedValue([]);
  listAvailability.mockResolvedValue([]);
  record.mockResolvedValue({ crewId: sessionId, revision: 1 });
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", allowed);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("V2-C3C-UI crew route", () => {
  it("is not found outside V2, and reads or writes nothing", async () => {
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", value);
      expect((await GET(get())).status).toBe(404);
      expect((await POST(post(command))).status).toBe(404);
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("lists and records through CrewContactApplication unchanged, after the browser pairing check", async () => {
    const read = await GET(get());
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual({ crew: [], availability: [], canEdit: false });
    expect(list).toHaveBeenCalledWith({ version: "crew-contact-query.v1" });
    expect(listAvailability).toHaveBeenCalledWith({ version: "crew-availability-query.v1" });
    const saved = await POST(post(command));
    expect(saved.status).toBe(201);
    expect(record).toHaveBeenCalledWith(command);
    expect(pair).toHaveBeenCalledTimes(3);
    expect(pair).toHaveBeenCalledWith(expect.anything(), sessionId);
  });

  // #1370 desktop Codex P2 (7640748609): a designed page's read is bound to the session it was loaded under.
  it("refuses a read bound to another session before reading anything, and serves the page's own", async () => {
    const bound = (value: string) => new Request("http://localhost/api/v2-backend/crew", { headers: { "x-jobguard-page-session": value } });
    const refused = await GET(bound(pageSessionBinding("another-session")));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: "SESSION_CHANGED" });
    expect(list).not.toHaveBeenCalled();
    expect((await GET(bound(pageSessionBinding(sessionId)))).status).toBe(200);
  });

  // CREW-PS (from #1124's safety check): a crew screen left open from one firm, after the same person signs into
  // another firm in a second tab, must not add the typed contact to the firm the cookie now names.
  it("refuses a save bound to another session before recording anything, and saves the page's own", async () => {
    const bound = (value: string) => post(command, { origin: allowed, "x-jobguard-page-session": value });
    const refused = await POST(bound(pageSessionBinding("another-session")));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: "SESSION_CHANGED" });
    expect(record).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
    const saved = await POST(bound(pageSessionBinding(sessionId)));
    expect(saved.status).toBe(201);
    expect(record).toHaveBeenCalledWith(command);
  });

  // Outside review P1 (22 Dec): the job plan's crew picker sent no binding, and a request with none was served for
  // whichever firm the cookie named. Now a signed-in read or save without one is refused before anything is touched.
  it("refuses a signed-in read or save that sends no page session, before reading or recording anything", async () => {
    const read = await GET(new Request("http://localhost/"));
    expect(read.status).toBe(409);
    expect(await read.json()).toEqual({ code: "SESSION_CHANGED" });
    const save = await POST(post(command, { origin: allowed }));
    expect(save.status).toBe(409);
    expect(await save.json()).toEqual({ code: "SESSION_CHANGED" });
    expect(workspace).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    // Signed out stays 401, whatever is sent.
    session.mockReturnValueOnce(false);
    expect((await GET(new Request("http://localhost/"))).status).toBe(401);
  });

  it("refuses a linked session without its exact pairing before any read or write", async () => {
    for (const [error, status, code] of [[new PracticeAccessError("UNAUTHENTICATED"), 401, "UNAUTHENTICATED"],
      [new AuthError("UNAUTHENTICATED"), 401, "UNAUTHENTICATED"], [new AuthError("TENANT_FORBIDDEN"), 403, "FORBIDDEN"]] as const) {
      pair.mockRejectedValue(error);
      for (const response of [await GET(get()), await POST(post(command))]) {
        expect(response.status).toBe(status);
        expect((await response.json()).code).toBe(code);
      }
    }
    expect(workspace).not.toHaveBeenCalled();
  });

  it("refuses no session, a foreign or missing origin, and a bad body, with nothing recorded", async () => {
    session.mockReturnValueOnce(false).mockReturnValueOnce(false);
    expect((await GET(get())).status).toBe(401);
    expect((await POST(post(command))).status).toBe(401);
    for (const headers of [{ origin: "https://other.invalid", ...own() }, own() as Record<string, string>]) {
      const response = await POST(post(command, headers));
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("ORIGIN_FORBIDDEN");
    }
    expect((await POST(post("{"))).status).toBe(400);
    expect(record).not.toHaveBeenCalled();
  });

  it("keeps the crew-contact codes", async () => {
    for (const [code, status, shown] of [["CREW_CONTACT_INVALID", 400, "CREW_CONTACT_INVALID"],
      ["CREW_CONTACT_VERSION_CONFLICT", 409, "CREW_CONTACT_VERSION_CONFLICT"],
      ["CREW_CONTACT_COMMAND_CONFLICT", 409, "CREW_CONTACT_COMMAND_CONFLICT"],
      ["CREW_CONTACT_EDITOR_REQUIRED", 403, "FORBIDDEN"]] as const) {
      record.mockRejectedValueOnce(new CrewContactError(code));
      const response = await POST(post(command));
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(shown);
    }
  });
});
