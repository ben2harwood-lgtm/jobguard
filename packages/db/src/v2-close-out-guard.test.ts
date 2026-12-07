import { afterEach, describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { assertFinalAccountOpen, assertNoLiveStageDraft } from "./v2-close-out-guard.js";

const tenant = "18000000-0000-4000-8000-000000000001", job = "18000000-0000-4000-8000-000000000002";
const saved = { v2: process.env.JOBGUARD_LOCAL_V2, env: process.env.JOBGUARD_ENV };
afterEach(() => {
  if (saved.v2 === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = saved.v2;
  if (saved.env === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = saved.env;
});
function fakeClient(answers: { tables?: boolean; live?: number; locked?: boolean }) {
  const sql: string[] = [];
  const client = { query: async (text: string) => {
    sql.push(text.replace(/\s+/gu, " ").trim());
    if (text.includes("to_regclass")) return { rows: [{ ok: answers.tables ?? true }], rowCount: 1 };
    if (text.includes("count(*)")) return { rows: [{ n: answers.live ?? 0 }], rowCount: 1 };
    if (text.includes("final_account_lock")) return { rows: [], rowCount: answers.locked ? 1 : 0 };
    return { rows: [], rowCount: 1 };
  } } as unknown as PoolClient;
  return { client, sql };
}
const onV2 = () => { process.env.JOBGUARD_LOCAL_V2 = "1"; process.env.JOBGUARD_ENV = "synthetic_demo"; };

describe("V2-G6 close-out guards", () => {
  it("does nothing off the local V2 practice stack, so main's lock is unchanged", async () => {
    delete process.env.JOBGUARD_LOCAL_V2; process.env.JOBGUARD_ENV = "synthetic_demo";
    const { client, sql } = fakeClient({ live: 1 });
    await assertNoLiveStageDraft(client, tenant, job);
    expect(sql).toEqual([]);
    process.env.JOBGUARD_LOCAL_V2 = "1"; process.env.JOBGUARD_ENV = "production";
    await assertNoLiveStageDraft(client, tenant, job);
    expect(sql).toEqual([]);
  });
  it("does nothing on a V2 database without the stage draft tables", async () => {
    onV2();
    const { client, sql } = fakeClient({ tables: false, live: 1 });
    await assertNoLiveStageDraft(client, tenant, job);
    expect(sql).toHaveLength(1);
  });
  it("takes K5B-1's locks in its order, then refuses V2_STAGE_DRAFT_OPEN while a draft is live", async () => {
    onV2();
    const { client, sql } = fakeClient({ live: 1 });
    await expect(assertNoLiveStageDraft(client, tenant, job)).rejects.toMatchObject({ code: "V2_STAGE_DRAFT_OPEN" });
    expect(sql[1]).toContain("FROM app.quote_draft");
    expect(sql[1]).toContain("FOR UPDATE");
    expect(sql[2]).toContain("pg_advisory_xact_lock");
    expect(sql[3]).toContain("v2_stage_invoice_draft_withdrawal");
  });
  it("lets the lock through when every draft is withdrawn", async () => {
    onV2();
    await expect(assertNoLiveStageDraft(fakeClient({ live: 0 }).client, tenant, job)).resolves.toBeUndefined();
  });
  it("refuses a new draft FINAL_ACCOUNT_LOCKED once the account is locked, and allows it before", async () => {
    await expect(assertFinalAccountOpen(fakeClient({ locked: true }).client, tenant, job)).rejects.toMatchObject({ code: "FINAL_ACCOUNT_LOCKED" });
    await expect(assertFinalAccountOpen(fakeClient({ locked: false }).client, tenant, job)).resolves.toBeUndefined();
  });
});
