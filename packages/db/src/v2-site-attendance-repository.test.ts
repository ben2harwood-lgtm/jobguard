import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import type { VerifiedTenantContext } from "./tenant-context.js";
import { SiteAttendanceRepository } from "./v2-site-attendance-repository.js";

const query = vi.hoisted(() => vi.fn());
vi.mock("./tenant-context.js", () => ({
  withTenant: (_pool: Pool, _context: VerifiedTenantContext, run: (db: unknown) => unknown) => run({ $client: { query } }),
}));

it.each([
  ["JOB_NOT_LIVE", "SITE_ATTENDANCE_JOB_NOT_LIVE"],
  ["JOB_NOT_FOUND", "NOT_FOUND"],
])("checks live status before attendance locks, replay or writes on %s", async (message, code) => {
  const jobId = randomUUID();
  query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes("app.require_watchdog_live")) throw new Error(message);
    if (sql.includes("app.v2_work_plan_editor")) return { rows: [{ id: randomUUID() }] };
    if (sql.includes("INSERT INTO app.v2_site_attendance")) throw new Error("reached attendance INSERT");
    return { rows: [] };
  });
  await expect(new SiteAttendanceRepository({} as Pool).record({} as VerifiedTenantContext, jobId, randomUUID(), {
    version: "v2-site-attendance-command.v1", commandId: randomUUID(), day: "2026-12-29",
    person: { kind: "builder" }, expectedVersion: 0, onSite: true,
  })).rejects.toMatchObject({ code });
  expect(query.mock.calls).toEqual([
    [expect.stringContaining("app.v2_work_plan_editor"), expect.any(Array)],
    ["SELECT app.require_watchdog_live($1::uuid)", [jobId]],
  ]);
});
