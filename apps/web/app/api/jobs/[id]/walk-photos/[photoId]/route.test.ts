import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => {
  class PracticeAccessError extends Error {}
  class EvidenceError extends Error {}
  class WatchdogError extends Error { code = "WATCHDOG"; }
  class WalkPhotoLimitError extends Error { constructor(readonly code: string) { super(code); } }
  return { PracticeAccessError, EvidenceError, WatchdogError, WalkPhotoLimitError, saveV2WalkPhoto: vi.fn(), readV2WalkPhoto: vi.fn() };
});
vi.mock("@jobguard/db", () => db);
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("../../../../contractor/origin", () => ({ isTrustedBrowserOrigin: () => true }));
vi.mock("../../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: async () => true }));
vi.mock("../../../../../lib/page-session", () => ({ samePageSession: () => true, pageSessionRefusal: () => null }));
vi.mock("../../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
import { GET, PUT } from "./route";

const context = { params: Promise.resolve({ id: "job", photoId: "photo" }) };
// A streamed body, so the declared length and what actually arrives can differ.
function put(chunks: number[], declared: number) {
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (const size of chunks) controller.enqueue(new Uint8Array(size).fill(1));
    controller.close();
  } });
  return new Request("http://127.0.0.1/api/jobs/job/walk-photos/photo", { method: "PUT", body, duplex: "half",
    headers: { "content-type": "image/png", "content-length": String(declared), "x-captured-at": "2026-12-21T00:00:00.000Z" } } as RequestInit);
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
});

describe("WALK-PHOTO photo upload route", () => {
  it("passes exactly the declared bytes to the save", async () => {
    db.saveV2WalkPhoto.mockResolvedValue({ version: "walk-photo-saved.v1" });
    const response = await put([3, 4], 7);
    const result = await PUT(response, context);
    expect(result.status).toBe(200);
    expect(db.saveV2WalkPhoto.mock.calls[0]?.[2].bytes).toEqual(new Uint8Array(7).fill(1));
  });
  it("stops reading once the body runs past its declared length, and saves nothing", async () => {
    for (const [chunks, declared] of [[[5, 5, 5], 6], [[2], 6]] as const) {
      const result = await PUT(put([...chunks], declared), context);
      expect(result.status).toBe(413);
      expect(await result.json()).toEqual({ code: "INVALID_SIZE" });
    }
    expect(db.saveV2WalkPhoto).not.toHaveBeenCalled();
  });
  it("refuses a declared length over 20 MB before reading", async () => {
    expect((await PUT(put([1], 20 * 1024 * 1024 + 1), context)).status).toBe(413);
    expect(db.saveV2WalkPhoto).not.toHaveBeenCalled();
  });
  it("turns the pilot photo limits into 409 with their own codes", async () => {
    for (const code of ["PHOTO_TOO_LARGE", "JOB_PHOTO_LIMIT", "FIRM_PHOTO_SPACE_FULL"]) {
      db.saveV2WalkPhoto.mockRejectedValueOnce(new db.WalkPhotoLimitError(code));
      const result = await PUT(put([4], 4), context);
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ code });
    }
  });
  it("G1 walk 28 Dec: the pilot takes and shows walk photos (the save and read check the pilot database)", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    db.saveV2WalkPhoto.mockResolvedValue({ version: "walk-photo-saved.v1" });
    db.readV2WalkPhoto.mockResolvedValue({ contentType: "image/jpeg", bytes: Buffer.from([1, 2]) });
    expect((await PUT(put([4], 4), context)).status).toBe(200);
    const read = await GET(new Request("http://127.0.0.1/api/jobs/job/walk-photos/photo"), context);
    expect([read.status, read.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
  });
  it("stays shut outside the V2 rehearsal and pilot, and touches nothing", async () => {
    for (const env of ["production", "demo", ""]) {
      vi.stubEnv("JOBGUARD_ENV", env);
      expect((await PUT(put([4], 4), context)).status).toBe(404);
      expect((await GET(new Request("http://127.0.0.1/api/jobs/job/walk-photos/photo"), context)).status).toBe(404);
    }
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await PUT(put([4], 4), context)).status).toBe(404);
    expect(db.saveV2WalkPhoto).not.toHaveBeenCalled();
    expect(db.readV2WalkPhoto).not.toHaveBeenCalled();
  });
});
