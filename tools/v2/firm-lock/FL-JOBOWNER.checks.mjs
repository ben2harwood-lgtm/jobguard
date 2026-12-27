// JOB-OWNER (migration 2389): in the shared practice tenant a job must belong to a firm for every runtime read and
// write, so a job (and with it every firm-locked row on it) can never be readable by every firm.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { JobRepository } from "../../../packages/db/dist/index.js";

export const families = {};
const migration = new URL("../../../packages/db/migrations/2389_v2_job_owner.sql", import.meta.url);
const repo = new URL("../../../", import.meta.url);

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;
  const rolledBack = new Error("JOB-OWNER rollback");
  // Triggers and foreign keys off, as runtime: the row rules are the only thing that can refuse the write.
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
    FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname LIKE 'v2_practice_job_owner%' ORDER BY 1`)).rows;
  const firmJob = async scope => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT id, practice_session_digest AS digest FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"))).rows[0];
  // A stored job with no owner that wasn't imported, as an old row or an owner-role writer could leave one (set-up only).
  const plantNoOwner = async (tenant, source) => {
    const id = randomUUID(), client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const { rowCount } = await client.query(`INSERT INTO app.job SELECT r.* FROM app.job j, LATERAL jsonb_populate_record(j,
          jsonb_build_object('id', $1::uuid, 'tenant_id', $2::uuid, 'practice_session_digest', NULL, 'practice_scenario', NULL)) r
        WHERE j.id = $3 AND j.provenance::text <> 'imported'`, [id, tenant, source]);
      assert.equal(rowCount, 1);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return id;
  };
  const dropJob = id => admin.query("DELETE FROM app.job WHERE id = $1", [id]);
  const sees = async (scope, id) => (await withTenant(runtime, scope, db => db.$client.query(
    "SELECT count(*)::int AS n FROM app.job WHERE id = $1", [id]))).rows[0].n === 1;

  test("JOB-OWNER: no firm reads a stored job that belongs to no firm in the shared tenant; owned jobs and other tenants are unchanged", async () => {
    const { firmA, firmB, firmBReal } = await contexts();
    const shared = firmA.tenantId, own = firmBReal.tenantId;
    assert.notEqual(own, shared, "firm B's real company has a tenant of its own");
    const mine = await firmJob(firmA);
    const inside = await plantNoOwner(shared, mine.id), elsewhere = await plantNoOwner(own, mine.id);
    try {
      for (const [name, scope] of [["firm A", firmA], ["firm B", firmB]]) assert.equal(await sees(scope, inside), false, `${name} can't read it`);
      assert.equal(await sees(firmA, mine.id), true, "firm A still reads its own job");
      assert.equal(await sees(firmB, mine.id), false, "firm B still can't read firm A's job");
      assert.equal(await sees(firmBReal, elsewhere), true, "a company's own tenant still reads a job with no practice owner");
      // The owner roles still see it, so it is quarantined, not lost.
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.job WHERE id = $1", [inside])).rows[0].n, 1);
    } finally {
      await dropJob(inside);
      await dropJob(elsewhere);
    }
  });

  test("JOB-OWNER: a firm can't write a job with no firm into the shared tenant, through the real role, triggers on", async () => {
    const { firmA, firmB, firmBReal } = await contexts();
    const shared = firmA.tenantId;
    // The real runtime pool and its triggers: the shape JobRepository.create writes.
    for (const [name, scope] of [["firm A", firmA], ["firm B", firmB]]) {
      await refused(new JobRepository(runtime).create(scope, ["job:update"], { title: "Fictional no-owner job" }),
        `${name}: JobRepository.create's job with no owner is refused in the shared tenant`);
      await refused(asRuntime(scope, ...noOwner(shared)), `${name}: the same with triggers off`);
    }
    const mine = await firmJob(firmA);
    const owned = ["INSERT INTO app.job (id, tenant_id, title, practice_session_digest, practice_scenario) VALUES ($1, $2, 'Fictional owned job', $3, 'home')",
      [randomUUID(), shared, mine.digest]];
    await accepted(asRuntime(firmA, ...owned), "firm A still adds a job it owns");
    await refused(asRuntime(firmB, ...owned), "firm B still can't add a job owned by firm A (2001's rule, unchanged)");
    await accepted(asRuntime(firmBReal, ...noOwner(firmBReal.tenantId)), "a company's own tenant is unchanged");
    const { rows: [{ grants }] } = await admin.query(`SELECT string_agg(p, ',' ORDER BY p) AS grants
      FROM unnest(ARRAY['DELETE','INSERT','SELECT','UPDATE']) p WHERE has_table_privilege('jobguard_runtime', 'app.job', p)`);
    assert.equal(grants, "INSERT,SELECT", "2389 changes no grant");
    assert.deepEqual((await policies()).map(row => [row.name, row.command, row.permissive, row.roles, row.check]),
      [["v2_practice_job_owner", "*", false, ["jobguard_runtime"], null]], "one restrictive rule for every runtime read and write");
  });

  // Codex S7-P1-1: the two job writers that can name no owner. JobRepository.create has no caller in either app, and
  // capture always passes the session's own practice owner and is held to the shared tenant.
  test("JOB-OWNER: no app code calls JobRepository.create, and capture always passes the session's practice owner", () => {
    const uses = [];
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) { if (!["node_modules", ".next", "dist", "e2e"].includes(entry.name)) walk(path); continue; }
        if (!/\.(ts|tsx)$/u.test(entry.name) || /\.(test|spec)\.tsx?$/u.test(entry.name)) continue;
        const text = readFileSync(path, "utf8").replace(/import[^;]*from\s*"@jobguard\/db";/gu, "");
        for (const match of text.matchAll(/\bJobRepository\b(.{0,40})/gu)) uses.push(`${path.slice(repo.pathname.length)}: ${match[1]}`);
      }
    };
    walk(new URL("apps/api/src", repo).pathname);
    walk(new URL("apps/web/app", repo).pathname);
    assert.ok(uses.length > 0, "the scan finds the app's JobRepository uses");
    assert.deepEqual(uses.filter(use => !/^[^:]+: \([^)]*\)\s*\.readWorkspace\(/u.test(use) && !/: Error\b/u.test(use)), [],
      "every app use of JobRepository only reads a job");
    const capture = readFileSync(new URL("apps/api/src/capture/capture.application.ts", repo), "utf8");
    assert.match(capture, /requested_tenant_id!==DEMO_TENANT_ID\)throw/u, "capture is held to the shared tenant");
    assert.match(capture, /practiceSessionDigest:practice\.digest/u, "and always passes the session's practice owner");
  });

  test("JOB-OWNER: 2389 closes a real read and write, and runs twice", async () => {
    const { firmA, firmB } = await contexts();
    const sql = readFileSync(migration, "utf8"), before = await policies();
    const jobs = async () => (await admin.query("SELECT count(*)::int AS n, md5(string_agg(id::text, ',' ORDER BY id)) AS ids FROM app.job")).rows[0];
    const mine = await firmJob(firmA), inside = await plantNoOwner(firmA.tenantId, mine.id);
    try {
      const stored = await jobs();
      try {
        await admin.query("DROP POLICY v2_practice_job_owner ON app.job");
        assert.equal(await sees(firmB, inside), true, "without 2389 every firm reads a job that belongs to no firm");
        await accepted(asRuntime(firmA, ...noOwner(firmA.tenantId)), "and a firm could add one");
      } finally {
        await admin.query(sql);
      }
      assert.equal(await sees(firmB, inside), false, "hidden again");
      await refused(asRuntime(firmA, ...noOwner(firmA.tenantId)), "refused again");
      await admin.query(sql);
      assert.deepEqual(await policies(), before);
      assert.deepEqual(await jobs(), stored, "no job row changed");
    } finally {
      await dropJob(inside);
    }
  });
}
