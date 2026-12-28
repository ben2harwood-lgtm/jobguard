// FM-M1: a pilot count never blocks or rolls back the builder's action. These force each failure the recorder can meet.
import type { Pool } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifiedTenantContextForQueuedJob, type VerifiedTenantContext } from "./tenant-context.js";
import { pilotSessionRef, recordPilotEvent } from "./v2-pilot-event-repository.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const JOB = "7a000000-0000-4000-8000-000000000001";
let saved: string | undefined;
beforeEach(() => { saved = process.env.JOBGUARD_ENV; });
afterEach(() => { if (saved === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = saved; });

/** A pool whose record query answers with `answer` (a row, or an error to throw); every other statement succeeds. */
function pool(answer: { added: boolean } | Error) {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, _values?: unknown[]) => {
      statements.push(sql);
      if (sql.includes("v2_pilot_record_event")) {
        if (answer instanceof Error) throw answer;
        return { rows: [answer] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: vi.fn(async () => client) } as unknown as Pool, statements, client };
}

it("off a pilot server it never opens a transaction", async () => {
  process.env.JOBGUARD_ENV = "synthetic_demo";
  const fake = pool({ added: true });
  expect(await recordPilotEvent(fake.pool, verifiedTenantContextForQueuedJob(TENANT), "session-1", "job_started", JOB)).toBe(false);
  expect(fake.pool.connect).not.toHaveBeenCalled();
});

it("a database failure is logged by event and code only, rolled back, and never thrown", async () => {
  process.env.JOBGUARD_ENV = "pilot_no_charge";
  const fake = pool(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
  const warn = vi.fn();
  expect(await recordPilotEvent(fake.pool, verifiedTenantContextForQueuedJob(TENANT), "session-2", "job_started", JOB, warn)).toBe(false);
  expect(warn).toHaveBeenCalledWith("pilot event not recorded", { event: "job_started", code: "57014" });
  expect(fake.statements.at(-1)).toBe("ROLLBACK");
  expect(JSON.stringify(warn.mock.calls)).not.toContain(JOB);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("session-2");
});

it("a refused context is caught the same way", async () => {
  process.env.JOBGUARD_ENV = "pilot_no_charge";
  const fake = pool({ added: true });
  const warn = vi.fn();
  const forged = { tenantId: TENANT } as VerifiedTenantContext;
  expect(await recordPilotEvent(fake.pool, forged, "session-3", "help_needed", null, warn)).toBe(false);
  expect(warn).toHaveBeenCalledWith("pilot event not recorded", { event: "help_needed", code: "INVALID_TENANT_CONTEXT" });
});

it("sends a one-way session reference, never the session itself, and asks about an opened job once", async () => {
  process.env.JOBGUARD_ENV = "pilot_no_charge";
  const fake = pool({ added: true });
  const context = verifiedTenantContextForQueuedJob(TENANT);
  expect(await recordPilotEvent(fake.pool, context, "session-4", "job_opened", JOB)).toBe(true);
  const call = fake.client.query.mock.calls.find(([sql]) => String(sql).includes("v2_pilot_record_event"));
  expect(call?.[1]).toEqual(["job_opened", JOB, pilotSessionRef("session-4")]);
  expect(pilotSessionRef("session-4")).toMatch(/^[a-f0-9]{64}$/u);
  expect(JSON.stringify(call)).not.toContain("session-4");
  expect(await recordPilotEvent(fake.pool, context, "session-4", "job_opened", JOB)).toBe(false);
  expect(fake.pool.connect).toHaveBeenCalledTimes(1);
});
