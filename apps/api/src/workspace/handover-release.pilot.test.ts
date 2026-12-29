import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ marker: true, calls: [] as string[] }));
vi.mock("@jobguard/db", () => {
  class HandoverReleaseError extends Error { constructor(readonly code: string) { super(code); } }
  class PracticeAccessError extends Error { constructor(readonly code: string) { super(code); } }
  return {
    HandoverReleaseError, PracticeAccessError, practiceMaterialPool: (pool: unknown) => pool,
    requireV2Features: vi.fn(async () => {
      if (process.env.JOBGUARD_ENV === "pilot_no_charge" && !h.marker) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
      return process.env.JOBGUARD_ENV === "pilot_no_charge" ? "pilot" : "rehearsal";
    }),
    HandoverReleaseRepository: class {
      async list() { h.calls.push("list"); return { siteComplete: true, releases: [] }; }
      async release() { h.calls.push("release"); return { release: {}, token: "t", replayed: false }; }
      async open() { h.calls.push("open"); return { status: "open" }; }
    },
  };
});
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { async job() { h.calls.push("job"); return { context: { tenantId: "t" }, digest: "d" }; } } }));
const { HandoverReleaseApplication, HandoverLinkApplication } = await import("./handover-release.application.js");

beforeEach(() => { h.marker = true; h.calls = []; vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); });
afterEach(() => vi.unstubAllEnvs());

describe("HO-SEND: G3 in the V2 pilot", () => {
  it("reads releases in the pilot and says so", async () => {
    await expect(new HandoverReleaseApplication({} as never, "s").read("j")).resolves.toMatchObject({ environment: "pilot_no_charge" });
  });
  it("never makes a plain release in the pilot: the only way is the email the builder taps", async () => {
    await expect(new HandoverReleaseApplication({} as never, "s").command("j", { version: "v2-handover-release-command.v1" }))
      .rejects.toMatchObject({ code: "HANDOVER_EMAIL_REQUIRED" });
    expect(h.calls).not.toContain("release");
  });
  it("needs the pilot database marker, for the builder and the customer link", async () => {
    h.marker = false;
    await expect(new HandoverReleaseApplication({} as never, "s").read("j")).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(new HandoverLinkApplication({} as never).open("token")).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    expect(h.calls).toEqual([]);
  });
  it("stays shut in production and outside local V2", () => {
    for (const [env, local] of [["production", "1"], ["pilot_no_charge", "0"]]) {
      vi.stubEnv("JOBGUARD_ENV", env); vi.stubEnv("JOBGUARD_LOCAL_V2", local);
      expect(() => new HandoverReleaseApplication({} as never, "s")).toThrow("SYNTHETIC_MODE_REQUIRED");
    }
  });
  it("rehearsal keeps the plain release", async () => {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    await expect(new HandoverReleaseApplication({} as never, "s").command("j", {})).resolves.toMatchObject({ token: "t" });
  });
});
