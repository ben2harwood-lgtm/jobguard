import { afterEach, describe, expect, it, vi } from "vitest";
import { enterLinkedPracticeCompany, PracticeResetUnavailableError } from "./blank-practice-company.js";

// CW-46 reset: in the V2 pilot a firm's jobs carry its one owner digest; "reset" would replace it. Refused before SQL.
const secret = "fictional-linked-practice-secret-over-32-characters";
const pool = (pilot: boolean) => {
  const calls: string[] = [];
  return { calls, query: vi.fn(async (sql: string) => { calls.push(sql); return { rows: [{ pilot }] }; }) };
};
const reset = { version: "linked-practice-company.v1", action: "reset" };
const enter = { version: "linked-practice-company.v1", action: "enter" };
const practice = "0b6f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4";

describe("CW-46 reset: enterLinkedPracticeCompany", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses reset in the pilot after reading only the pilot marker", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const db = pool(true);
    await expect(enterLinkedPracticeCompany(db as never, "identity", secret, reset, practice)).rejects.toBeInstanceOf(PracticeResetUnavailableError);
    expect(db.calls).toEqual(["SELECT identity.v2_is_pilot() AS pilot"]); // 2362: the identity pool reads the marker through identity.v2_is_pilot()
  });

  it("still enters in the pilot, and rehearsal still resets", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const pilot = pool(true);
    await enterLinkedPracticeCompany(pilot as never, "identity", secret, enter);
    expect(pilot.calls.at(-1)).toContain("identity.enter_linked_practice");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    const rehearsal = pool(false);
    await enterLinkedPracticeCompany(rehearsal as never, "identity", secret, reset, practice);
    expect(rehearsal.calls).toHaveLength(1);
    expect(rehearsal.calls[0]).toContain("identity.enter_linked_practice");
  });
});
