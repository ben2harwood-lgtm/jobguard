// JOB-OWNER-WRITE (migration 2389): a runtime write into the shared practice tenant must give the job a firm, so a
// job (and with it every firm-locked row on it) can never sit there belonging to no firm.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

export const families = {};
const migration = new URL("../../../packages/db/migrations/2389_v2_job_owner_write.sql", import.meta.url);
const names = ["v2_practice_job_owner_insert", "v2_practice_job_owner_update"];

export function register(helpers) {
  const { test, assert, admin, withTenant, contexts } = helpers;
  const rolledBack = new Error("JOB-OWNER rollback");
  // Triggers and foreign keys are off, so the row rules are the only thing that can refuse the write.
  const asRuntime = (scope, sql, values) => withTenant(admin, scope, async db => {
    await db.$client.query("SET LOCAL session_replication_role = replica");
    await db.$client.query("SET LOCAL ROLE jobguard_runtime");
    await db.$client.query(sql, values);
    throw rolledBack;
  });
  const accepted = (promise, message) => assert.rejects(promise, error => error === rolledBack, message);
  const refused = (promise, message) => assert.rejects(promise,
    error => error.code === "42501" && /row-level security/u.test(error.message), message);
  const noOwner = (tenant, title = "Fictional no-owner job") =>
    ["INSERT INTO app.job (id, tenant_id, title) VALUES ($1, $2, $3)", [randomUUID(), tenant, title]];
  const policies = async () => (await admin.query(`SELECT polname AS name, polcmd::text AS command, polpermissive AS permissive,
      polroles::regrole[]::text[] AS roles, pg_get_expr(polqual, polrelid) AS using, pg_get_expr(polwithcheck, polrelid) AS check
    FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = ANY($1) ORDER BY 1`, [names])).rows;

  test("JOB-OWNER: a firm can't write a job with no firm into the shared tenant; its own jobs and other tenants are unchanged", async () => {
    const { firmA, firmB, firmBReal } = await contexts();
    const shared = firmA.tenantId;
    assert.notEqual(firmBReal.tenantId, shared, "firm B's real company has a tenant of its own");
    for (const [name, scope] of [["firm A", firmA], ["firm B", firmB]]) {
      await refused(asRuntime(scope, ...noOwner(shared)), `${name} can't add a job with no practice owner to the shared tenant`);
    }
    const { rows: [{ digest }] } = await withTenant(helpers.runtime, firmA, db => db.$client.query(
      "SELECT practice_session_digest AS digest FROM app.job WHERE practice_session_digest IS NOT NULL LIMIT 1"));
    assert.ok(digest, "firm A has a job it owns");
    const owned = ["INSERT INTO app.job (id, tenant_id, title, practice_session_digest, practice_scenario) VALUES ($1, $2, 'Fictional owned job', $3, 'home')",
      [randomUUID(), shared, digest]];
    await accepted(asRuntime(firmA, ...owned), "firm A still adds a job it owns");
    await refused(asRuntime(firmB, ...owned), "firm B still can't add a job owned by firm A (2001's rule, unchanged)");
    await accepted(asRuntime(firmBReal, ...noOwner(firmBReal.tenantId)), "a company's own tenant is unchanged");

    // Runtime has no UPDATE on app.job; the update rule is there for the day it does, and changes no read.
    const { rows: [{ grants }] } = await admin.query(`SELECT string_agg(p, ',' ORDER BY p) AS grants
      FROM unnest(ARRAY['DELETE','INSERT','SELECT','UPDATE']) p WHERE has_table_privilege('jobguard_runtime', 'app.job', p)`);
    assert.equal(grants, "INSERT,SELECT", "2389 changes no grant");
    const shape = await policies();
    assert.deepEqual(shape.map(row => [row.name, row.command, row.permissive, row.roles, row.using]),
      [["v2_practice_job_owner_insert", "a", false, ["jobguard_runtime"], null],
        ["v2_practice_job_owner_update", "w", false, ["jobguard_runtime"], "true"]]);
    assert.equal(new Set(shape.map(row => row.check)).size, 1, "insert and update check the same rule");
  });

  test("JOB-OWNER: 2389 closes a real write, and runs twice", async () => {
    const { firmA } = await contexts();
    const sql = readFileSync(migration, "utf8"), before = await policies();
    const jobs = async () => (await admin.query("SELECT count(*)::int AS n, md5(string_agg(id::text, ',' ORDER BY id)) AS ids FROM app.job")).rows[0];
    const stored = await jobs();
    assert.equal(before.length, 2);
    try {
      for (const name of names) await admin.query(`DROP POLICY ${name} ON app.job`);
      await accepted(asRuntime(firmA, ...noOwner(firmA.tenantId)), "without 2389 a firm could add a job that belongs to no firm");
    } finally {
      await admin.query(sql);
    }
    await refused(asRuntime(firmA, ...noOwner(firmA.tenantId)), "refused again");
    await admin.query(sql);
    assert.deepEqual(await policies(), before);
    assert.deepEqual(await jobs(), stored, "no job row changed");
  });
}
