import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ save: vi.fn(), pair: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}), enforcePracticePair: db.pair }));
vi.mock("@jobguard/db", () => {
  class EvidenceError extends Error {} class PracticeAccessError extends Error {}
  class WatchdogError extends Error { constructor(public code: string) { super(code); } }
  return { saveV2SitePhoto: db.save, EvidenceError, PracticeAccessError, WatchdogError };
});
import { JobWorkStateError } from "@jobguard/core";
import { pageSessionBinding } from "../../../../lib/page-session";
import { POST } from "./route";

const origin = "https://phone.example.invalid";
const context = { params: Promise.resolve({ id: "job" }) };
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
function request(body: BodyInit | null = png, from: string | null = origin, headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:3456/api/jobs/job/site-photo", { method: "POST", body, duplex: "half",
    headers: { "content-type": "image/png", "x-jobguard-page-session": pageSessionBinding("session"), ...(from && { origin: from }), ...headers } } as RequestInit);
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", origin); vi.stubEnv("NODE_ENV", "production");
  for (const name of ["VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL", "CF_PAGES_URL"]) vi.stubEnv(name, "");
  db.pair.mockResolvedValue(true); db.save.mockResolvedValue({ version: "site-photo-saved.v1" });
});
afterEach(() => vi.unstubAllEnvs());

describe("site photo route", () => {
  it("saves the photo read from the body, with no-store", async () => {
    const response = await POST(request(), context);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(db.save.mock.calls[0]![2].bytes)).toEqual(Buffer.from(png));
  });
  it.each([null, "https://foreign.invalid"])("refuses origin %s despite forged forwarding, before anything is read or saved", async from => {
    const response = await POST(request(png, from, { "x-forwarded-host": "phone.example.invalid", "x-forwarded-proto": "https" }), context);
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: "ORIGIN_FORBIDDEN" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(db.pair).not.toHaveBeenCalled(); expect(db.save).not.toHaveBeenCalled();
  });
  it("fails closed without configured origins, even when Origin matches the request address", async () => {
    vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", ""); vi.stubEnv("AUTH_ALLOWED_ORIGIN", "");
    const response = await POST(request(png, "http://127.0.0.1:3456"), context);
    expect(response.status).toBe(403); expect(db.save).not.toHaveBeenCalled();
  });
  it("accepts a streamed body with no Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(png.subarray(0, 5)); c.enqueue(png.subarray(5)); c.close(); } });
    const response = await POST(request(stream), context);
    expect(response.status).toBe(200); expect(Buffer.from(db.save.mock.calls[0]![2].bytes)).toEqual(Buffer.from(png));
  });
  it("stops reading a streamed body once it passes 20 MB, whatever Content-Length says", async () => {
    const chunk = new Uint8Array(1024 * 1024); let sent = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 40) c.enqueue(chunk); else c.close(); } });
    const response = await POST(request(stream, origin, { "content-length": "100" }), context);
    expect(response.status).toBe(413); expect(db.save).not.toHaveBeenCalled();
    expect(sent).toBeLessThan(40);
  });
  it("refuses a declared size over 20 MB before reading", async () => {
    const response = await POST(request(png, origin, { "content-length": String(20 * 1024 * 1024 + 1) }), context);
    expect(response.status).toBe(413); expect(db.pair).not.toHaveBeenCalled();
  });
  it("refuses an empty body", async () => {
    const response = await POST(request(new Uint8Array(0)), context);
    expect(response.status).toBe(413); expect(db.save).not.toHaveBeenCalled();
  });
  // Outside review (Neon, cc8b5056): the phone retries only 401, 408, 429 and 5xx, so a final refusal must not be a 503.
  it("refuses a locked or closed job with its typed 409, not a 503 the phone would retry", async () => {
    for (const code of ["POST_LOCK_WORK_REQUIRES_LINKED_JOB", "JOB_WORK_CLOSED", "JOB_NOT_LIVE"] as const) {
      db.save.mockRejectedValueOnce(new JobWorkStateError(code));
      const response = await POST(request(), context);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code });
    }
    db.save.mockRejectedValueOnce(new Error("database down"));
    expect((await POST(request(), context)).status).toBe(503);
  });

  it("refuses another page's session", async () => {
    const response = await POST(request(png, origin, { "x-jobguard-page-session": "other" }), context);
    expect(response.status).toBe(409); expect(db.save).not.toHaveBeenCalled();
  });
});
