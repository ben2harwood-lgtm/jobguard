import { describe, expect, it } from "vitest";
import { requireV2Features } from "./v2-feature-gate.js";

const rehearsal = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" };
const pilot = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" };
function pool(answers: Array<unknown>) {
  const calls: string[] = [];
  return { calls, query: async (sql: string) => {
    calls.push(sql);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return { rows: [{ pilot: next }] };
  } };
}

describe("P4 requireV2Features", () => {
  it("keeps rehearsal env-only, with no database read", async () => {
    const db = pool([]);
    await expect(requireV2Features(db, "closed", rehearsal)).resolves.toBe("rehearsal");
    expect(db.calls).toEqual([]);
  });

  it("opens an open site in pilot only on a pilot-marked database, read once per pool", async () => {
    const db = pool([true]);
    await expect(requireV2Features(db, "open", pilot)).resolves.toBe("pilot");
    await expect(requireV2Features(db, "open", pilot)).resolves.toBe("pilot");
    expect(db.calls).toEqual(["SELECT app.v2_is_pilot() AS pilot"]);
  });

  it("refuses closed sites, unmarked databases and other envs", async () => {
    await expect(requireV2Features(pool([true]), "closed", pilot)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(requireV2Features(pool([false]), "open", pilot)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(requireV2Features(pool(["t"]), "open", pilot)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(requireV2Features(pool([true]), "open", { JOBGUARD_ENV: "pilot_no_charge" })).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    await expect(requireV2Features(pool([true]), "open", { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production" })).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  });

  it("does not cache a failed marker read", async () => {
    const db = pool([new Error("connection lost"), true]);
    await expect(requireV2Features(db, "open", pilot)).rejects.toThrow("connection lost");
    await expect(requireV2Features(db, "open", pilot)).resolves.toBe("pilot");
    expect(db.calls).toHaveLength(2);
  });
});
