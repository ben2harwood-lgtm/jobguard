import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { assertV2CloseOutOnV2Database, recordV2CloseOutActor, v2CloseOutPool } from "./v2-close-out-authority.js";

const credential = "a".repeat(64);
const tenantSetup = "SELECT set_config('app.tenant_id', $1, true)";

describe("Q74 V2 close-out authority", () => {
  it("adds the credential only beside withTenant's tenant setup, and only as a V2-database CASE", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const pool = v2CloseOutPool({ connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool, credential);
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query(tenantSetup, ["t"]);
    const sql = query.mock.calls.map(call => (call as unknown[])[0]);
    expect(sql).toEqual(["BEGIN", expect.stringContaining("CASE WHEN current_database()='jobguard_v2_local' THEN $1 ELSE '' END"), tenantSetup]);
    expect((query.mock.calls[1] as unknown[])[1]).toEqual([credential]);
  });
  it("refuses a malformed credential", () => {
    expect(() => v2CloseOutPool({} as Pool, "namespace")).toThrow("FORBIDDEN");
  });
  it("never refuses off the V2 database and runs nothing else there", async () => {
    const query = vi.fn(async () => ({ rows: [{ v2: false }] }));
    await assertV2CloseOutOnV2Database({ query } as never);
    expect(query).toHaveBeenCalledOnce();
  });
  it("on the V2 database refuses 42501 without a live V2 credential and passes with one", async () => {
    const run = (ok: boolean) => assertV2CloseOutOnV2Database({ query: vi.fn().mockResolvedValueOnce({ rows: [{ v2: true }] })
      .mockResolvedValueOnce({ rows: [{ ok }] }) } as never);
    await expect(run(false)).rejects.toMatchObject({ message: "FORBIDDEN", code: "42501" });
    await expect(run(true)).resolves.toBeUndefined();
  });
  const row = { event: "lock" as const, tenantId: "t", jobId: "j", rowId: "r", commandId: "c" };
  it("Q74-D: off the V2 database records nothing and runs only current_database()", async () => {
    const query = vi.fn(async () => ({ rows: [{ v2: false, credential: null }] }));
    await recordV2CloseOutActor({ $client: { query } } as never, row);
    expect(query).toHaveBeenCalledOnce();
  });
  it("Q74-D: on the V2 database a money write without the person's credential refuses 42501", async () => {
    for (const credentialValue of [null, "namespace"]) {
      const query = vi.fn(async () => ({ rows: [{ v2: true, credential: credentialValue }] }));
      await expect(recordV2CloseOutActor({ $client: { query } } as never, row)).rejects.toMatchObject({ code: "42501" });
    }
  });
  it("Q74-D: a replay finds the record already written and adds nothing", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ v2: true, credential }] })
      .mockResolvedValueOnce({ rows: [{ member: "m" }] }).mockResolvedValueOnce({ rows: [{}], rowCount: 1 });
    await recordV2CloseOutActor({ $client: { query } } as never, row);
    expect(query).toHaveBeenCalledTimes(3);
    expect((query.mock.calls[2] as unknown[])[1]).toEqual(["t", "v2.close_out.lock_recorded", "j", "r"]);
  });
});
