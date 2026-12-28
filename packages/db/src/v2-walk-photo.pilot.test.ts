// G1 walk 28 Dec: walk photos in the V2 pilot. The save and the read open in the pilot only on a pilot-marked database
// (requireV2Features), as every other pilot write does; outside the V2 rehearsal and pilot they stay shut.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ marked: true, calls: [] as string[] }));
vi.mock("./practice-session.js", () => {
  class PracticeAccessError extends Error { constructor(readonly code: string) { super(code); } }
  return { PracticeAccessError,
    authorizePracticeJob: vi.fn(async () => { h.calls.push("authorize"); throw new Error("STOP_AFTER_GATE"); }) };
});
vi.mock("./v2-feature-gate.js", () => ({ requireV2Features: vi.fn(async (_pool: unknown, site: string) => {
  h.calls.push(`gate:${site}`);
  if (process.env.JOBGUARD_ENV === "synthetic_demo") return "rehearsal";
  if (process.env.JOBGUARD_ENV === "pilot_no_charge" && h.marked) return "pilot";
  throw Object.assign(new Error("SYNTHETIC_MODE_REQUIRED"), { code: "SYNTHETIC_MODE_REQUIRED" });
}) }));
vi.mock("./tenant-context.js", () => ({ withTenant: vi.fn() }));
vi.mock("./audit.js", () => ({ appendAuditBatch: vi.fn() }));
vi.mock("./v2-proof-requirement.js", () => ({ v2ProofEditor: vi.fn() }));

const { saveV2WalkPhoto, readV2WalkPhoto } = await import("./v2-walk-photo.js");
const job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d", photo = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";
const body = { version: "walk-photo.v1", jobId: job, photoId: photo, capturedAt: "2026-12-28T10:04:24.169Z",
  contentType: "image/jpeg", bytes: new Uint8Array([1, 2, 3]) };
beforeEach(() => { h.marked = true; h.calls = []; vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); });
afterEach(() => vi.unstubAllEnvs());

describe("WALK-PHOTO in the V2 pilot", () => {
  it("the pilot reaches the job's own firm check for a save and a read", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await expect(saveV2WalkPhoto({} as never, "session", body)).rejects.toThrow("STOP_AFTER_GATE");
    await expect(readV2WalkPhoto({} as never, "session", job, photo)).rejects.toThrow("STOP_AFTER_GATE");
    expect(h.calls).toEqual(["gate:open", "authorize", "gate:open", "authorize"]);
  });
  it("a pilot server on a database not marked pilot is refused before any read", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); h.marked = false;
    await expect(saveV2WalkPhoto({} as never, "session", body)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(readV2WalkPhoto({} as never, "session", job, photo)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    expect(h.calls).not.toContain("authorize");
  });
  it("outside V2 (production, or no local V2 flag) nothing is checked or read", async () => {
    for (const [local, env] of [["1", "production"], ["0", "pilot_no_charge"], ["0", "synthetic_demo"]]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
      await expect(saveV2WalkPhoto({} as never, "session", body)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(readV2WalkPhoto({} as never, "session", job, photo)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(h.calls).toEqual([]);
  });
});
