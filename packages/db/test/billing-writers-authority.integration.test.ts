import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

// Billing writers, live side (#1228 Neon r1 LATER; #1225 P3-2). The F4 owner table says export and the chase actions belong to finance
// through app.cb_authority. This test proves, after every migration has run, that every routine writing a billing table is one of the
// pinned writers, and that each pinned writer and command step asks app.cb_authority for write authority before its first write.
// A new routine that writes billing rows, or a later redefinition that drops or moves the authority call, fails here.
let f: WorkFixture;
beforeAll(async () => { f = await createWorkFixture(); }, 240_000);
afterAll(async () => closeWorkFixture(f));

type Routine = { name: string; secdef: boolean; config: string[] | null; publicExecute: boolean; def: string };
let routines: Routine[];
beforeAll(async () => {
  routines = (await f.admin.query<Routine>(`SELECT p.proname AS name, p.prosecdef AS secdef, p.proconfig AS config,
      has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute", pg_get_functiondef(p.oid) AS def
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.prokind='f' ORDER BY 1`)).rows;
});
function one(name: string): Routine {
  const found = routines.filter(r => r.name === name);
  expect(found, `app.${name} has exactly one definition`).toHaveLength(1);
  return found[0]!;
}
// The function body only: the CREATE line names the routine and its arguments, which are not statements.
const bodyOf = (def: string) => def.slice(def.indexOf("$function$"));
const writes = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+app\.(\w+)/gi;
const billingTable = (table: string) => /^billing_/.test(table) || table === "contractor_receipt_line_allocation";

const writers = ["cb_delivery", "cb_derive", "cb_export", "cb_ingest"];
// Command steps that write the shared receipt or the delivery outbox for a billing command, and must hold the same authority.
const steps = ["cb_begin", "cb_complete", "cb_delivery_step"];
const writeCall = "app.cb_authority(p_session,p_job,true)";

describe("billing writers ask app.cb_authority first", () => {
  it("the routines that write billing tables are exactly the pinned writers", () => {
    const found = routines.filter(r => [...bodyOf(r.def).matchAll(writes)].some(m => billingTable(m[1]!))).map(r => r.name);
    expect(found).toEqual(writers);
  });
  for (const name of [...writers, ...steps]) {
    it(`app.${name} runs as definer on a fixed search path, is not executable by PUBLIC, and asks for write authority before its first write`, () => {
      const r = one(name);
      expect(r.secdef).toBe(true);
      expect(r.config).toContain("search_path=pg_catalog");
      expect(r.publicExecute).toBe(false);
      const body = bodyOf(r.def);
      const call = body.indexOf(writeCall);
      expect(call, `app.${name} calls ${writeCall}`).toBeGreaterThan(0);
      const firstWrite = body.search(writes);
      expect(firstWrite, `app.${name} writes something`).toBeGreaterThan(0);
      expect(call, `app.${name} checks authority before its first write`).toBeLessThan(firstWrite);
    });
  }
  it("app.cb_authority refuses with BILLING_FORBIDDEN, and the write path checks the finance grant and its revocation again under lock", () => {
    const body = bodyOf(one("cb_authority").def);
    expect(body).toMatch(/IF a IS NULL THEN RAISE EXCEPTION 'BILLING_FORBIDDEN'/);
    const writePath = body.slice(body.indexOf("IF p_write THEN"));
    expect(writePath).toContain("pg_advisory_xact_lock_shared(hashtextextended(t::text,54))");
    expect(writePath).toContain("g.role='finance' AND g.scope_kind='tenant' AND g.scope_id=t");
    expect(writePath).toMatch(/NOT EXISTS\(SELECT 1 FROM app\.role_grant_revocation r WHERE\(r\.tenant_id,r\.grant_id\)=\(t,g\.id\)\)\) THEN RAISE EXCEPTION 'BILLING_FORBIDDEN'/);
  });
});
