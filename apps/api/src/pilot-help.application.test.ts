import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ record: [] as unknown[][], access: [] as string[] }));
vi.mock("@jobguard/db", async original => ({
  ...await original<typeof import("@jobguard/db")>(),
  recordPilotEvent: vi.fn(async (...args: unknown[]) => { calls.record.push(args); return true; }),
}));
vi.mock("./practice-access.js", () => ({
  PracticeAccess: class {
    session() { calls.access.push("session"); return Promise.resolve({ context: { tenantId: "t" } }); }
    job(id: string) { calls.access.push(`job:${id}`); return Promise.resolve({ context: { tenantId: "t" } }); }
  },
}));
import { PilotHelpApplication, pilotHelpKey } from "./pilot-help.application.js";

const JOB = "11111111-1111-4111-8111-111111111111";
const HOUR = 3_600_000;
beforeEach(() => { calls.record = []; calls.access = []; });
afterEach(() => vi.unstubAllEnvs());

describe("FM-M1b pilot help tap", () => {
  it("in the pilot counts help_needed against the job, keyed to the session, job and clock hour", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    const app = new PilotHelpApplication({} as never, "session-1", () => 5 * HOUR + 10);
    expect(await app.record(JOB)).toEqual({ pilot: true });
    expect(calls.access).toEqual([`job:${JOB}`]);
    expect(calls.record[0]!.slice(2)).toEqual([pilotHelpKey("session-1", JOB, 5), "help_needed", JOB]);
  });
  it("two taps in one hour give one key (the door keeps one); the next hour or another job gives a new one", () => {
    expect(pilotHelpKey("s", JOB, 5)).toBe(pilotHelpKey("s", JOB, 5));
    expect(pilotHelpKey("s", JOB, 6)).not.toBe(pilotHelpKey("s", JOB, 5));
    expect(pilotHelpKey("s", null, 5)).not.toBe(pilotHelpKey("s", JOB, 5));
  });
  it("with no job, checks the session only", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await new PilotHelpApplication({} as never, "session-1", () => 0).record(null);
    expect(calls.access).toEqual(["session"]);
    expect(calls.record[0]![4]).toBeNull();
  });
  it("outside the pilot still checks the session but counts nothing", async () => {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    expect(await new PilotHelpApplication({} as never, "session-1").record(JOB)).toEqual({ pilot: false });
    expect(calls.access).toEqual([`job:${JOB}`]);
    expect(calls.record).toEqual([]);
  });
});
