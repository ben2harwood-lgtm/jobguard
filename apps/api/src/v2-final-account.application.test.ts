import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";

const f = vi.hoisted(() => ({ editor: vi.fn(), v2Read: vi.fn(), mainRead: vi.fn(), assemble: vi.fn(), read: vi.fn(), reader: undefined as unknown, job: vi.fn() }));
vi.mock("@jobguard/db", async original => {
  const db = await original<typeof import("@jobguard/db")>();
  return { ...db, v2ProofEditor: f.editor, readV2JobProofStatement: f.v2Read, readJobProofStatement: f.mainRead,
    withTenant: async (_pool: unknown, _context: unknown, work: (tx: unknown) => unknown) => work({ tx: true }),
    FinalAccountCommandService: class { constructor(_pool: unknown, reader: unknown) { f.reader = reader; } assemble = f.assemble; read = f.read; } };
});
vi.mock("./practice-access.js", () => ({ PracticeAccess: class { job = f.job; } }));
import { DEMO_MEMBERSHIP_ID, PracticeAccessError } from "@jobguard/db";
import { V2FinalAccountApplication } from "./v2-final-account.application.js";

const jobId = randomUUID(), session = randomUUID(), context = { tenantId: randomUUID() };
const pool = {} as Pool;
const view = { statement: null, requiredEvidenceType: "electrical_certificate", stage: "electrical-stage", canChange: false, blockage: null };
beforeEach(() => {
  vi.clearAllMocks(); f.job.mockResolvedValue({ context }); f.editor.mockResolvedValue(randomUUID()); f.v2Read.mockResolvedValue(view);
  f.assemble.mockResolvedValue(undefined); f.read.mockResolvedValue({ id: randomUUID() });
});

it("V2-AUTH-2: main's service gets the V2 proof reader, which re-checks the linked binding in the transaction it is given", async () => {
  const application = new V2FinalAccountApplication(pool, session);
  const reader = f.reader as (db: unknown, job: string, revision?: string) => Promise<unknown>;
  const tx = { inside: "main's transaction" }, revision = randomUUID();
  expect(await reader(tx, jobId, revision)).toBe(view);
  expect(f.editor).toHaveBeenCalledWith(tx, session);
  expect(f.v2Read).toHaveBeenCalledWith(tx, session, jobId, revision);
  expect(f.mainRead).not.toHaveBeenCalled();
  f.editor.mockResolvedValueOnce(null);
  await expect(reader(tx, jobId)).rejects.toBeInstanceOf(PracticeAccessError);
  expect(f.v2Read).toHaveBeenCalledTimes(1);
  expect(application).toBeDefined();
});

it("builds with main's command and the shared practice membership, after the binding check", async () => {
  const commandId = randomUUID();
  const result = await new V2FinalAccountApplication(pool, session).build(jobId, { version: "final-account.assemble.v1", commandId, expectedRevision: 1 });
  expect(f.assemble).toHaveBeenCalledWith(context, { version: "final-account.assemble.v1", commandId, actorMembershipId: DEMO_MEMBERSHIP_ID, jobId, expectedRevision: 1 });
  expect(result).toMatchObject({ version: 1, environment: "synthetic_demo", jobId });
});

it("refuses an unbound or missing session before main's command, and a malformed command", async () => {
  f.editor.mockResolvedValue(null);
  await expect(new V2FinalAccountApplication(pool, session).build(jobId, { version: "final-account.assemble.v1", commandId: randomUUID() }))
    .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  await expect(new V2FinalAccountApplication(pool).build(jobId, { version: "final-account.assemble.v1", commandId: randomUUID() }))
    .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  f.editor.mockResolvedValue(randomUUID());
  await expect(new V2FinalAccountApplication(pool, session).build(jobId, { version: "final-account.assemble.v1", commandId: randomUUID(), actorMembershipId: randomUUID() }))
    .rejects.toThrow();
  expect(f.assemble).not.toHaveBeenCalled();
});
