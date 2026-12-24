import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CaptureApplicationError } from "@jobguard/api/workspace";
import { CaptureConflictError, PracticeAccessError } from "@jobguard/db";

const stub = vi.hoisted(() => ({ create: vi.fn(), session: vi.fn(), authenticated: true, denied: null as Response | null }));
const token = "10000000-0000-4000-8000-000000000001";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => stub.authenticated ? { value: token } : undefined }) }));
vi.mock("@jobguard/db", async original => ({ ...await original<typeof import("@jobguard/db")>(), authenticatePracticeSession: stub.session }));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/linked-practice-entry", () => ({ enforcePracticePair: vi.fn() }));
vi.mock("../../../lib/synthetic-server", async original => {
  const actual = await original<typeof import("../../../lib/synthetic-server")>();
  return { ...actual, syntheticPool: () => ({}),
    practiceFailure: (error: unknown) => stub.denied ?? actual.practiceFailure(error) };
});
vi.mock("../../../lib/workspace-server", () => ({ workspaceApplication: async () => ({ capture: { create: stub.create } }) }));
import { POST } from "./route";
import { pageSessionBinding } from "../../../lib/page-session";

const body = { contractVersion: "job_capture_v1", captureId: "capture", source: { kind: "text", text: "Fictional work" } };
const request = () => new Request("http://capture.test/api/jobs/capture", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => { vi.clearAllMocks(); stub.authenticated = true; stub.denied = null; });
afterEach(() => vi.unstubAllGlobals());

it("reports a reused capture ID as a conflict, retaining input without alleging a database outage", async () => {
  stub.create.mockRejectedValueOnce(new CaptureConflictError("A capture id cannot be reused for different source data"));
  const response = await POST(request());
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "CAPTURE_ID_REUSED", originalInputRetained: true });
});
it("keeps unexpected database errors private and distinguishable from capture conflicts", async () => {
  stub.create.mockRejectedValueOnce(new Error("private connection detail"));
  const response = await POST(request());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "DATABASE_UNAVAILABLE", originalInputRetained: true });
});
it.each([["INVALID_CAPTURE", 400], ["TENANT_FORBIDDEN", 403]] as const)("preserves %s refusals", async (code, status) => {
  stub.create.mockRejectedValueOnce(new CaptureApplicationError(code));
  const response = await POST(request());
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code, originalInputRetained: true });
});
it("refuses missing sessions before calling capture", async () => {
  stub.authenticated = false;
  expect((await POST(request())).status).toBe(401);
  expect(stub.create).not.toHaveBeenCalled();
});
it.each([["NOT_FOUND", 404], ["UNAUTHENTICATED", 401]] as const)("maps typed %s practice refusals without disclosing another session's job", async (code, status) => {
  stub.create.mockRejectedValueOnce(new PracticeAccessError(code));
  const response = await POST(request());
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});
it("preserves practice access refusals ahead of generic error handling", async () => {
  stub.create.mockRejectedValueOnce(new Error("refused"));
  stub.denied = new Response(JSON.stringify({ code: "SESSION_EXPIRED" }), { status: 401 });
  expect(await POST(request())).toBe(stub.denied);
});
// H1 PL-03: the session is checked before the body is read, and a body past 1 MiB is refused without calling capture.
it.each(["declared", "streamed"])("refuses an expired session before checking a %s oversized body", async kind => {
  stub.session.mockRejectedValueOnce(new PracticeAccessError("UNAUTHENTICATED"));
  const sent = new Request("http://capture.test/api/jobs/capture", { method: "POST", body: "x".repeat(1_048_577) });
  if (kind === "declared") sent.headers.set("content-length", "1048577");
  const response = await POST(sent);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ code: "UNAUTHENTICATED" });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(stub.session).toHaveBeenCalledWith({}, token);
  expect(sent.bodyUsed).toBe(false);
  expect(stub.create).not.toHaveBeenCalled();
});
it("refuses a body past 1 MiB, declared or streamed, and never calls capture", async () => {
  const huge = JSON.stringify({ ...body, source: { kind: "text", text: "x".repeat(1_048_577) } });
  const declared = new Request("http://capture.test/api/jobs/capture", { method: "POST", headers: { "content-type": "application/json", "content-length": String(huge.length) }, body: huge });
  const cancel = vi.fn();
  const streamed = new Request("http://capture.test/api/jobs/capture", { method: "POST", headers: { "content-type": "application/json" }, body: new ReadableStream({ cancel, start(controller) { for (let i = 0; i < 20; i++) controller.enqueue(new TextEncoder().encode("x".repeat(60_000))); controller.close(); } }), duplex: "half" } as RequestInit);
  for (const sent of [declared, streamed]) {
    const response = await POST(sent);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ code: "INVALID_CAPTURE", originalInputRetained: true });
  }
  expect(stub.create).not.toHaveBeenCalled();
  expect(declared.bodyUsed).toBe(false);
  expect(cancel).toHaveBeenCalledTimes(1);
});
it("reads a capture at the 50,000-character cap and passes it on unchanged", async () => {
  stub.create.mockResolvedValueOnce({ jobId: "job" });
  const words = { ...body, source: { kind: "text", text: "é\"".repeat(25_000) } };
  const response = await POST(new Request("http://capture.test/api/jobs/capture", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(words) }));
  expect(response.status).toBe(201);
  expect(stub.create).toHaveBeenCalledWith(words);
});
it("does not read the body of a request without a session", async () => {
  stub.authenticated = false;
  const sent = request();
  expect((await POST(sent)).status).toBe(401);
  expect(sent.bodyUsed).toBe(false);
});
// CW-22 re-check: a guided practice draft must carry the binding of the page's own sign-in, or nothing is saved.
it("refuses a practice draft from a page loaded under another sign-in, or with no binding, before calling capture", async () => {
  const practice = (binding?: string) => new Request("http://capture.test/api/jobs/capture", { method: "POST",
    headers: { "content-type": "application/json", ...(binding ? { "x-jobguard-page-session": binding } : {}) }, body: JSON.stringify({ ...body, practiceJob: true }) });
  for (const binding of [undefined, pageSessionBinding("another-session")]) {
    const response = await POST(practice(binding));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "SESSION_CHANGED", originalInputRetained: true });
  }
  expect(stub.create).not.toHaveBeenCalled();
  stub.create.mockResolvedValueOnce({ jobId: "job" });
  expect((await POST(practice(pageSessionBinding(token)))).status).toBe(201);
  // An ordinary draft is unchanged: no binding needed.
  stub.create.mockResolvedValueOnce({ jobId: "job" });
  expect((await POST(request())).status).toBe(201);
});
it("refuses a practice draft in the V2 pilot before calling capture, and still makes an ordinary draft there", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  try {
    const practice = new Request("http://capture.test/api/jobs/capture", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, practiceJob: true }) });
    const refused = await POST(practice);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ code: "PRACTICE_JOB_REFUSED", originalInputRetained: true });
    expect(stub.create).not.toHaveBeenCalled();
    stub.create.mockResolvedValueOnce({ jobId: "job" });
    expect((await POST(request())).status).toBe(201);
    expect(stub.create).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllEnvs(); }
});
