import type { JobHelpers, TaskList } from "graphile-worker";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { registerDataKeepingSweep } from "./v2-data-keeping-task.js";

describe("DK-01 scheduled data keeping", () => {
  it.each([["production", true], ["pilot_no_charge", true], ["synthetic_demo", false]] as const)(
    "does not register for %s with local V2 %s", (environment, local) => {
      const tasks: TaskList = {};
      expect(registerDataKeepingSweep(tasks, {} as Pool, environment, local)).toBe("");
      expect(tasks).toEqual({});
    });
  it("still sweeps the next job when one transaction fails and reports the failure for retry", async () => {
    const tasks: TaskList = {};
    const row = { tenant_id: crypto.randomUUID(), job_id: crypto.randomUUID(), last_event: crypto.randomUUID(), contract_form: "simple" };
    const next = { ...row, job_id: crypto.randomUUID(), last_event: crypto.randomUUID() };
    const query = vi.fn().mockResolvedValueOnce({ rows: [row, next] }).mockRejectedValueOnce(new Error("rollback"));
    registerDataKeepingSweep(tasks, { query } as unknown as Pool, "synthetic_demo", true);
    await expect(tasks.v2_data_keeping_sweep!({}, {} as JobHelpers)).rejects.toThrow("rollback");
    expect(query.mock.calls[2]?.[1]).toEqual([next.tenant_id, next.job_id, next.last_event, next.contract_form]);
  });
  it("runs daily using only database candidates and their original work event and form", async () => {
    const tasks: TaskList = {};
    const row = { tenant_id: crypto.randomUUID(), job_id: crypto.randomUUID(), last_event: crypto.randomUUID(), contract_form: "deed" };
    const query = vi.fn().mockResolvedValue({ rows: [row] });
    expect(registerDataKeepingSweep(tasks, { query } as unknown as Pool, "synthetic_demo", true))
      .toBe("15 2 * * * v2_data_keeping_sweep");
    await tasks.v2_data_keeping_sweep!({ job_id: crypto.randomUUID(), today: "2100-01-01" }, {} as JobHelpers);
    expect(query.mock.calls).toEqual([["SELECT * FROM app.v2_expired_jobs()"],
      ["SELECT app.v2_sweep_job($1,$2,$3,$4)", [row.tenant_id, row.job_id, row.last_event, "deed"]]]);
  });
});
