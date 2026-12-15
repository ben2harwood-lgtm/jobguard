import type { TaskList } from "graphile-worker";
import type { Pool } from "pg";
import { z } from "zod";

const candidate = z.strictObject({
  tenant_id: z.guid(), job_id: z.guid(), last_event: z.guid(), contract_form: z.enum(["simple", "deed"]),
});

// No caller-supplied job, date or authority. Each call rechecks one job and commits independently.
export function registerDataKeepingSweep(tasks: TaskList, worker: Pool, environment: string, localV2: boolean) {
  if (!localV2 || environment !== "synthetic_demo") return "";
  tasks.v2_data_keeping_sweep = async () => {
    const due = z.array(candidate).parse((await worker.query("SELECT * FROM app.v2_expired_jobs()")).rows);
    let failure: unknown;
    for (const row of due) {
      try {
        await worker.query("SELECT app.v2_sweep_job($1,$2,$3,$4)",
          [row.tenant_id, row.job_id, row.last_event, row.contract_form]);
      } catch (error) {
        // Let later jobs run, then tell Graphile to retry. Committed jobs replay without another event.
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  return "15 2 * * * v2_data_keeping_sweep";
}
