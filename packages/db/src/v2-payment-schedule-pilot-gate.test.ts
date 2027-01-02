import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { isPilotLinkedPracticeContext, verifiedTenantContextFromMembership, type AuthenticatedMembership, type VerifiedTenantContext } from "./tenant-context.js";
import { PaymentScheduleRepository } from "./v2-payment-schedule-repository.js";

// PILOT-SCHEDULE-CARD, Codex BQ5-P1: in the pilot the schedule repository itself requires the pilot database marker and
// a linked practice session the pilot admits. A context made elsewhere (outside the pilot, or on an unmarked database)
// is refused before any schedule row is read or written.
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const membership = { tenantId: id(1), membershipId: id(2), identityUserId: id(3) } as AuthenticatedMembership;
const practice = () => verifiedTenantContextFromMembership(membership, { kind: "practice", credential: "a".repeat(64) });
const MARKER = "SELECT app.v2_is_pilot() AS pilot";
const LINKED = "SELECT app.is_linked_practice_session($1) AND app.v2_pilot_linked_credential_allowed($1) AS linked";

// The database's three answers are separate: the pilot marker, whether the credential is a linked practice sign-in
// (app.is_linked_practice_session) and whether the pilot admits that linked sign-in (v2_pilot_linked_credential_allowed).
function pool(answers: { pilot: boolean; linked?: boolean; admitted?: boolean }) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (sql === MARKER) return { rows: [{ pilot: answers.pilot }] };
    if (sql === LINKED) return { rows: [{ linked: answers.linked === true && answers.admitted === true }] };
    throw new Error(`not reached in this test: ${sql}`);
  });
  const connect = vi.fn(async () => { throw new Error("no transaction may start before the pilot gate passes"); });
  return { pool: { query, connect } as unknown as Pool, query, connect };
}
const calls = (repository: PaymentScheduleRepository, context = practice()) => [
  () => repository.read(context, id(9)),
  () => repository.set(context, id(9), id(8), {}),
  () => repository.recordTaskDone(context, id(9), id(8), {}),
  () => repository.draftStage(context, id(9), id(8), {}),
  () => repository.withdrawDraft(context, id(9), id(8), {}),
];
afterEach(() => { vi.unstubAllEnvs(); });

it("in the pilot, an unmarked database refuses every schedule call after reading only the marker", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  for (let n = 0; n < 5; n += 1) {
    const fake = pool({ pilot: false });
    await expect(calls(new PaymentScheduleRepository(fake.pool))[n]!()).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    expect(fake.query.mock.calls.map(call => call[0])).toEqual([MARKER]);
    expect(fake.connect).not.toHaveBeenCalled();
  }
});

it("in the pilot, a marked database still refuses an unlinked practice credential, and a linked one the pilot hasn't admitted", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  // BQ8-P2-1: unlinked (even where the pilot would admit it) and linked-but-not-admitted are separate refusals.
  for (const answers of [{ pilot: true, linked: false, admitted: true }, { pilot: true, linked: true, admitted: false }]) {
    for (let n = 0; n < 5; n += 1) {
      const fake = pool(answers);
      await expect(calls(new PaymentScheduleRepository(fake.pool))[n]!()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      expect(fake.query.mock.calls.map(call => call[0])).toEqual([MARKER, LINKED]);
      expect(fake.query.mock.calls[1]![1]).toEqual(["a".repeat(64)]);
      expect(fake.connect).not.toHaveBeenCalled();
    }
  }
  // A context with no practice session (queued system work, or a real sign-in) is never a pilot practice caller.
  const fake = pool({ pilot: true, linked: true, admitted: true });
  const bare = verifiedTenantContextFromMembership(membership);
  await expect(new PaymentScheduleRepository(fake.pool).read(bare, id(9))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  expect(fake.query.mock.calls.map(call => call[0])).toEqual([MARKER]);
});

it("in the pilot, a marked database and an admitted linked session pass the gate", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const fake = pool({ pilot: true, linked: true, admitted: true });
  // Past the gate the read opens its tenant transaction, which this fake refuses: reaching it is the pass.
  await expect(new PaymentScheduleRepository(fake.pool).read(practice(), id(9))).rejects.toThrow("no transaction may start");
  expect(fake.query.mock.calls.map(call => call[0])).toEqual([MARKER, LINKED]);
});

it("outside the V2 modes nothing is read; the rehearsal needs no marker", async () => {
  for (const env of ["production_billing", "pilot_live"]) {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", env);
    const fake = pool({ pilot: true, linked: true, admitted: true });
    await expect(new PaymentScheduleRepository(fake.pool).read(practice(), id(9))).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    expect(fake.query).not.toHaveBeenCalled();
  }
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const fake = pool({ pilot: false });
  await expect(new PaymentScheduleRepository(fake.pool).read(practice(), id(9))).rejects.toThrow("no transaction may start");
  expect(fake.query).not.toHaveBeenCalled();
});

it("isPilotLinkedPracticeContext asks the database only for a stamped practice context", async () => {
  const fake = pool({ pilot: true, linked: true, admitted: true });
  expect(await isPilotLinkedPracticeContext(fake.pool, { tenantId: id(1) } as unknown as VerifiedTenantContext)).toBe(false);
  expect(await isPilotLinkedPracticeContext(fake.pool, verifiedTenantContextFromMembership(membership, { kind: "real", credential: "b".repeat(64) }))).toBe(false);
  expect(await isPilotLinkedPracticeContext(fake.pool, verifiedTenantContextFromMembership(membership))).toBe(false);
  expect(fake.query).not.toHaveBeenCalled();
  expect(await isPilotLinkedPracticeContext(fake.pool, practice())).toBe(true);
  expect(fake.query.mock.calls).toEqual([[LINKED, ["a".repeat(64)]]]);
});

// Codex IC20-P1: the credential goes only to a real database pool or client. An object of the caller's own that only
// has a query method is refused by the type check (this package's tsc covers its tests), so nothing outside this module
// can plant a query that reads the credential. Never called: only the type check matters here.
export function refusesCallerSuppliedExecutor(context: VerifiedTenantContext) {
  const planted = { query: async (_sql: string, values: unknown[]) => ({ rows: [{ linked: values.length > 0 }] }) };
  // @ts-expect-error A caller-supplied executor isn't a database pool or client.
  return isPilotLinkedPracticeContext(planted, context);
}
