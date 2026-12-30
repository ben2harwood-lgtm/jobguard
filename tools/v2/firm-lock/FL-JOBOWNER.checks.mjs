// JOB-OWNER (migration 2389): in the shared practice tenant a job must belong to a firm for every runtime read and
// write, so a job (and with it every firm-locked row on it) can never be readable by every firm.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CaptureRepository, JobRepository } from "../../../packages/db/dist/index.js";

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

  // Codex S7-P1-1 / S9-P1-1: the two job writers that can name no owner. The database refuses them whoever calls them
  // (alias, injected instance, worker, tool or script), so no caller can make a job that is no firm's here; a caller
  // that tried would get a loud 42501, never a silent leak. Capture with the session's owner still works end to end.
  test("JOB-OWNER: capture with no practice owner is refused in the shared tenant; with the owner it makes a job only that firm reads", async () => {
    const { firmA, firmB } = await contexts();
    const mine = await firmJob(firmA);
    const capture = (captureId, extra) => {
      const text = `Fit fictional cabinets ${captureId}`;
      const provenance = { kind: "extracted", span: { sourceId: captureId, sourceVersion: 1, start: 0, end: text.length } };
      return new CaptureRepository(runtime).persist(firmA, { ...extra, captureId, text, sourceKind: "text",
        promptVersion: "job-owner.v1", schemaVersion: "job-owner.v1", model: "fixture-only",
        proposal: { title: { value: text, provenance }, lines: [{ description: { value: text, provenance },
          quantity: { value: "1", provenance }, unit: { value: "item", provenance },
          unitPricePence: { value: null, provenance: { kind: "defaulted", note: "Builder prices the quote" } } }], materials: [], questions: [] } });
    };
    const kept = async id => (await admin.query("SELECT (SELECT count(*)::int FROM app.capture_source WHERE id = $1) AS sources, (SELECT count(*)::int FROM app.job_record_proposal WHERE capture_id = $1) AS proposals", [id])).rows[0];
    const bare = randomUUID();
    await refused(capture(bare, {}), "capture that names no practice owner is refused in the shared tenant");
    assert.deepEqual(await kept(bare), { sources: 0, proposals: 0 }, "and leaves nothing behind");
    const owned = await capture(randomUUID(), { practiceSessionDigest: mine.digest });
    const back = (await withTenant(runtime, firmA, db => db.$client.query(
      "SELECT practice_session_digest AS digest, practice_scenario AS scenario, provenance::text AS provenance FROM app.job WHERE id = $1", [owned.job_id]))).rows;
    assert.deepEqual(back, [{ digest: mine.digest, scenario: "capture", provenance: back[0]?.provenance }], "firm A reads back the captured job, owned by firm A");
    assert.equal(await sees(firmB, owned.job_id), false, "firm B can't read it");
  });

  // Codex S9-P2-3: no stored job loses its readers. The demo jobs with no owner are seeded only into the synthetic-demo
  // database, where 2389 does nothing, and the seeded V2 database holds no job of that kind at all.
  test("JOB-OWNER: the V2 database holds no stored job that 2389 hides, and the demo seed never writes here", async () => {
    assert.equal((await admin.query("SELECT current_database() AS db")).rows[0].db, "jobguard_v2_local");
    const { rows } = await admin.query(`SELECT id, title, provenance::text AS provenance FROM app.job
      WHERE tenant_id = '11111111-1111-4111-8111-111111111111' AND practice_session_digest IS NULL AND provenance::text <> 'imported'`);
    assert.deepEqual(rows, [], "every stored job in the shared tenant has a practice owner or is an import");
    const demo = readFileSync(new URL("packages/db/src/demo-bootstrap.ts", repo), "utf8");
    assert.match(demo, /SYNTHETIC_DATABASE_NAME = "jobguard_synthetic_demo"/u, "the demo seed's database");
    assert.match(demo, /pathname\.slice\(1\) !== SYNTHETIC_DATABASE_NAME\)/u, "the demo seed refuses any other database");
    assert.match(readFileSync(migration, "utf8"), /current_database\(\) <> 'jobguard_v2_local' THEN\s+RETURN/u, "2389 applies only in the V2 database");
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
