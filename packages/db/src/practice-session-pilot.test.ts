// CW-46: who may read a practice session outside rehearsal. In the V2 pilot only a linked session (one a real
// pilot identity entered through linked practice) on a pilot-marked database; everything else is refused before
// app.authenticate_practice_session is asked.
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { authenticatePracticeSession, issuePracticeSession } from "./practice-session.js";

const principal = { tenant_id: "11111111-1111-4111-8111-111111111111", membership_id: "d1500000-0000-4000-8000-000000000003", identity_user_id: "d1500000-0000-4000-8000-000000000001" };
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
function database({ pilot = true, linked = true } = {}) {
  const query = vi.fn(async (sql: string) => ({ rows:
    sql.includes("v2_is_pilot") ? [{ pilot }]
    : sql.includes("is_linked_practice_session") ? [{ linked }]
    : sql.includes("authenticate_practice_session") ? [principal] : [] }));
  return { pool: { query } as unknown as Pool, query };
}
const authenticated = (query: ReturnType<typeof database>["query"]) =>
  query.mock.calls.some(([sql]) => String(sql).includes("authenticate_practice_session"));
function pilotEnv() { vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); }
afterEach(() => vi.unstubAllEnvs());

it("admits a linked practice session in the pilot on a pilot-marked database", async () => {
  pilotEnv();
  const token = randomUUID();
  const { pool, query } = database();
  const auth = await authenticatePracticeSession(pool, token);
  expect(auth.membershipId).toBe(principal.membership_id);
  expect(query).toHaveBeenCalledWith("SELECT app.is_linked_practice_session($1) AND app.v2_pilot_linked_credential_allowed($1) AS linked", [digest(token)]);
  expect(authenticated(query)).toBe(true);
});

it("refuses a bare practice cookie, or a linked one whose membership may not use the pilot, before any session is read", async () => {
  pilotEnv();
  const { pool, query } = database({ linked: false });
  await expect(authenticatePracticeSession(pool, randomUUID())).rejects.toThrow("UNAUTHENTICATED");
  expect(authenticated(query)).toBe(false);
});

it("refuses the pilot without the database marker, and pilot env without the V2 switch", async () => {
  pilotEnv();
  const unmarked = database({ pilot: false });
  await expect(authenticatePracticeSession(unmarked.pool, randomUUID())).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
  expect(authenticated(unmarked.query)).toBe(false);
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  const plain = database();
  await expect(authenticatePracticeSession(plain.pool, randomUUID())).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
  expect(plain.query).not.toHaveBeenCalled();
});

it("never issues an anonymous practice session in the pilot, and production stays closed", async () => {
  pilotEnv();
  const { pool, query } = database();
  await expect(issuePracticeSession(pool)).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
  vi.stubEnv("JOBGUARD_ENV", "production");
  await expect(authenticatePracticeSession(pool, randomUUID())).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
  expect(query).not.toHaveBeenCalled();
});

it("leaves rehearsal unchanged: no linked-session check", async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const { pool, query } = database({ linked: false });
  await authenticatePracticeSession(pool, randomUUID());
  expect(query.mock.calls.some(([sql]) => String(sql).includes("is_linked_practice_session"))).toBe(false);
});

it("lets an admitted pilot session use the material-scoped pool, never production", async () => {
  const { practiceMaterialPool } = await import("./practice-session.js");
  const { pool } = database();
  pilotEnv();
  expect(practiceMaterialPool(pool, "a".repeat(64))).toBeTruthy();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  expect(() => practiceMaterialPool(pool, "a".repeat(64))).toThrow("SYNTHETIC_MODE_REQUIRED");
  vi.stubEnv("JOBGUARD_ENV", "production");
  expect(() => practiceMaterialPool(pool, "a".repeat(64))).toThrow("SYNTHETIC_MODE_REQUIRED");
});
