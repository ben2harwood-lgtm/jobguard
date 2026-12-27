// V2-FL-FX (migration 2352; replaces #981's 2057): firm check inside the two runtime-callable definers FL-F (#978)
// found leaking. Both practice firms share one backing tenant, so a definer that checks only the tenant hands firm B
// firm A's party snapshot, or tells firm B that firm A's job is live and takes a share lock on it.
import { readFileSync } from "node:fs";

const routines = ["app.require_current_job_parties(uuid,uuid)", "app.require_watchdog_live(uuid)"];

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;
  const query = (context, sql, params) => withTenant(runtime, context, db => db.$client.query(sql, params));
  let prepared;
  const prepare = () => prepared ??= (async () => {
    const { firmA, firmB } = await contexts();
    assert.equal(firmA.tenantId, firmB.tenantId, "both practice firms share one tenant");
    const { rows: [job] } = await query(firmA,
      "SELECT id FROM app.job WHERE status = 'live' AND practice_session_digest IS NOT NULL ORDER BY created_at DESC LIMIT 1");
    assert.ok(job, "positive control: firm A has a live practice job");
    assert.equal((await query(firmB, "SELECT id FROM app.job WHERE id = $1", [job.id])).rowCount, 0, "firm B can't select it");
    return { firmA, firmB, jobId: job.id };
  })();

  test("FL-FX: firm B cannot read firm A's party snapshot; firm A still can", async () => {
    const { firmA, firmB, jobId } = await prepare();
    const { rows: [own] } = await query(firmA, "SELECT app.require_current_job_parties($1, $2) AS snapshot", [firmA.tenantId, jobId]);
    assert.ok(own.snapshot && typeof own.snapshot === "object", "firm A reads its own party snapshot");
    await assert.rejects(query(firmB, "SELECT app.require_current_job_parties($1, $2)", [firmB.tenantId, jobId]),
      error => error.code === "P0002" && error.message === "NOT_FOUND");
  });

  test("FL-FX: firm B cannot learn that firm A's job is live; firm A still can", async () => {
    const { firmA, firmB, jobId } = await prepare();
    assert.equal((await query(firmA, "SELECT app.require_watchdog_live($1)", [jobId])).rowCount, 1);
    await assert.rejects(query(firmB, "SELECT app.require_watchdog_live($1)", [jobId]),
      error => error.code === "42501" && error.message === "JOB_NOT_FOUND");
  });

  test("FL-FX: another firm's job and a job that doesn't exist answer alike", async () => {
    const { firmB, jobId } = await prepare();
    const missing = "00000000-0000-4000-8000-00000000f1f1";
    const refusal = async (sql, params) => {
      try { await query(firmB, sql, params); return "allowed"; } catch (error) { return `${error.code} ${error.message}`; }
    };
    for (const [sql, args] of [
      ["SELECT app.require_current_job_parties($1, $2)", id => [firmB.tenantId, id]],
      ["SELECT app.require_watchdog_live($1)", id => [id]],
    ]) assert.equal(await refusal(sql, args(jobId)), await refusal(sql, args(missing)), sql);
  });

  test("FL-FX: 2352 keeps owner, definer, settings and grants, and applies twice unchanged", async () => {
    await prepare();
    const catalog = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS signature, p.proowner::regrole::text AS owner,
      p.prosecdef, p.proconfig, p.proacl::text AS acl, p.prosrc, has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime
      FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`, [routines])).rows;
    const before = await catalog();
    assert.equal(before.length, 2);
    for (const row of before) {
      assert.equal(row.owner, "jobguard_migration");
      assert.equal(row.prosecdef, true);
      assert.deepEqual(row.proconfig, ["search_path=pg_catalog, app"]);
      assert.equal(row.runtime, true);
      assert.match(row.prosrc, /V2-FL-FX/u, `${row.signature} carries the firm check`);
    }
    const migration = readFileSync(new URL("../../../packages/db/migrations/2352_v2_definer_firm_check.sql", import.meta.url), "utf8");
    for (let i = 0; i < 2; i++) {
      await admin.query(migration);
      assert.deepEqual(await catalog(), before);
    }
  });
}
