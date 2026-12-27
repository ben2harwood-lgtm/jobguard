import { afterEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { JobReadsApplication } from "./job-reads.application.js";
import { JOB_READS_MAX_JOBS } from "./job-reads.contracts.js";

const jobId = "00000000-0000-4000-8000-0000000000aa";
const untouched = () => { const connect = vi.fn(), query = vi.fn(); return { pool: { connect, query } as unknown as Pool, connect, query }; };
afterEach(() => vi.unstubAllEnvs());

it("does nothing outside V2", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  const { pool, connect, query } = untouched();
  await expect(new JobReadsApplication(pool, "session").read({ jobIds: [jobId], reads: ["value"] })).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  expect(connect).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
});

it.each([
  ["no jobs", { jobIds: [], reads: ["value"] }],
  ["too many jobs", { jobIds: Array.from({ length: JOB_READS_MAX_JOBS + 1 }, () => jobId), reads: ["value"] }],
  ["not a job id", { jobIds: ["1"], reads: ["value"] }],
  ["no reads", { jobIds: [jobId], reads: [] }],
  ["a read it doesn't offer", { jobIds: [jobId], reads: ["parties"] }],
  ["anything else", { jobIds: [jobId], reads: ["value"], tenantId: jobId }],
])("refuses %s before reaching the database", async (_, raw) => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  const { pool, connect, query } = untouched();
  await expect(new JobReadsApplication(pool, "session").read(raw)).rejects.toMatchObject({ code: "INVALID_JOB_READS" });
  expect(connect).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
});
