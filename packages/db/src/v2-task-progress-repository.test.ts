import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect, it, vi } from "vitest";
import type { VerifiedTenantContext } from "./tenant-context.js";
import { WorkPlanRepository } from "./v2-work-plan-repository.js";
import { TaskProgressRepository, taskProgressKinds } from "./v2-task-progress-repository.js";
import { appendAuditBatch } from "./audit.js";

vi.mock("./tenant-context.js", () => ({ withTenant: (db: unknown, _ctx: unknown, work: (db: unknown) => unknown) => work(db) }));
vi.mock("./practice-session.js", () => ({ PracticeAccessError: class extends Error {} }));
vi.mock("./audit.js", () => ({ appendAuditBatch: vi.fn() }));

// A final-account lock and a live job coexist until invoice issue. Model the SQL results independently.
it.each(taskProgressKinds)("refuses %s on a live job with a locked final account", async kind => {
  const command = { version: "v2-task-progress-command.v1", commandId: randomUUID(), quoteRevisionId: randomUUID(),
    scopeItemId: randomUUID(), taskKey: "decorating-paint", expectedVersion: 0, kind, note: "Paint" } as const;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("v2_work_plan_editor")) return { rows: [{ id: randomUUID() }] };
    if (sql.includes("FROM app.job ")) return { rowCount: 1, rows: [{ status: "live", locked: sql.includes("app.final_account_lock") }] };
    if (sql.includes("max(expected_version)")) return { rows: [{ next: 0 }] };
    if (sql.includes("INSERT INTO app.v2_task_progress")) return { rows: [{ ...command, version: 1 }] };
    return { rows: [] };
  });
  const effective = vi.spyOn(WorkPlanRepository.prototype, "hasEffectiveTask").mockResolvedValue(true);
  try {
    const repo = new TaskProgressRepository({ $client: { query } } as unknown as Pool);
    await expect(repo.record({ tenantId: randomUUID() } as VerifiedTenantContext, randomUUID(), "session", command))
      .rejects.toMatchObject({ code: "POST_LOCK_WORK_REQUIRES_LINKED_JOB" });
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO"))).toBe(false);
    expect(appendAuditBatch).not.toHaveBeenCalled();
  } finally {
    effective.mockRestore();
  }
});

it.each([
  ["live", false, null], ["live", true, "locked"], ["invoiced", true, "invoiced"], ["paid", true, "invoiced"],
] as const)("reports progress availability for %s (locked %s)", async (status, locked, closedReason) => {
  const query = async (sql: string) => ({ rows: sql.includes("FROM app.job ") ? [{ status, locked }] : [] });
  const repo = new TaskProgressRepository({ $client: { query } } as unknown as Pool);
  await expect(repo.view({ tenantId: randomUUID() } as VerifiedTenantContext, randomUUID()))
    .resolves.toEqual({ progress: [], closedReason });
});
