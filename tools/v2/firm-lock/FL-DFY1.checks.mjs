// DFY-1 (migration 2369): "Done for you today". Firm A/B proof for the record, its one writer's refusals, that runtime
// can't write the table itself, and that the migration is safe to run twice.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "done for you today": [["app.v2_done_for_you", "job_id"]] };

const record = "SELECT app.v2_record_done_for_you($1,$2,$3,$4,$5) AS written";

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;

  // Firm A's own job, as firm A reads it.
  const ownJob = async firmA => (await withTenant(runtime, firmA, db => db.$client.query(
    "SELECT id::text FROM app.job ORDER BY created_at DESC, id LIMIT 1"))).rows[0].id;
  // Runs inside a transaction that is always rolled back, and answers with the result or the refusal.
  const attempt = (context, run) => withTenant(runtime, context, async db => {
    await db.$client.query("SAVEPOINT dfy");
    try { return { ok: await run(db.$client) }; }
    catch (error) { return { code: error.code, message: error.message }; }
    finally { await db.$client.query("ROLLBACK TO SAVEPOINT dfy"); }
  });

  test("FL-DFY1: the writer records firm A's own job once per piece of work, and a rollback leaves nothing", async () => {
    const { firmA } = await contexts();
    const job = await ownJob(firmA);
    const source = `fl-dfy1:${randomUUID()}`;
    const result = await attempt(firmA, async client => [
      (await client.query(record, [firmA.tenantId, job, "plan_drafted", source, null])).rows[0].written,
      (await client.query(record, [firmA.tenantId, job, "plan_drafted", source, null])).rows[0].written,
      (await client.query("SELECT count(*)::int AS n FROM app.v2_done_for_you WHERE source_ref=$1", [source])).rows[0].n,
    ]);
    assert.deepEqual(result, { ok: [true, false, 1] }, "a retry of the same work writes nothing");
    assert.equal((await admin.query("SELECT 1 FROM app.v2_done_for_you WHERE source_ref=$1", [source])).rowCount, 0,
      "rolled back with its work");
    // A price line needs its count, and only a price line has one.
    for (const [kind, count] of [["prices_filled", null], ["prices_filled", 0], ["plan_drafted", 2]]) {
      const refused = await attempt(firmA, client => client.query(record, [firmA.tenantId, job, kind, `fl-dfy1:${randomUUID()}`, count]));
      assert.equal(refused.code, "23514", `${kind} with ${count}`);
    }
  });

  test("FL-DFY1: firm B's writer answers for firm A's job exactly as for a job that doesn't exist", async () => {
    const { firmA, firmB, firmBReal } = await contexts();
    const job = await ownJob(firmA);
    const answer = async (context, target) => {
      const { code, message } = await attempt(context, client => client.query(record, [context.tenantId, target, "plan_drafted", `fl-dfy1:${randomUUID()}`, null]));
      return { code, message };
    };
    const missing = await answer(firmB, randomUUID());
    assert.deepEqual(missing, { code: "42501", message: "DONE_FOR_YOU_JOB_NOT_FOUND" });
    assert.deepEqual(await answer(firmB, job), missing, "firm B, sharing the backing tenant");
    // Another tenant named while bound to one's own is refused the same way.
    const crossed = await attempt(firmBReal, client => client.query(record, [firmA.tenantId, job, "plan_drafted", `fl-dfy1:${randomUUID()}`, null]));
    assert.deepEqual({ code: crossed.code, message: crossed.message }, missing);
  });

  // Outside review P2 (22 Dec): the duplicate check was tenant-wide, so a source already used on another job answered
  // "duplicate" for a missing job, and could hide a second job's line. It is per job now.
  test("FL-DFY1: a source used on one job neither hides another job's line nor answers for a missing job", async () => {
    const { firmA } = await contexts();
    const jobs = (await withTenant(runtime, firmA, db => db.$client.query(
      "SELECT id::text FROM app.job ORDER BY created_at DESC, id LIMIT 2"))).rows.map(row => row.id);
    assert.equal(jobs.length, 2, "firm A has two jobs to compare");
    const source = `fl-dfy1:${randomUUID()}`, missingJob = randomUUID();
    const result = await attempt(firmA, async client => {
      const first = (await client.query(record, [firmA.tenantId, jobs[0], "plan_drafted", source, null])).rows[0].written;
      const second = (await client.query(record, [firmA.tenantId, jobs[1], "plan_drafted", source, null])).rows[0].written;
      const lines = (await client.query("SELECT count(*)::int AS n FROM app.v2_done_for_you WHERE source_ref=$1", [source])).rows[0].n;
      await client.query("SAVEPOINT missing");
      let missing;
      try { await client.query(record, [firmA.tenantId, missingJob, "plan_drafted", source, null]); missing = "written"; }
      catch (error) { missing = `${error.code} ${error.message}`; }
      finally { await client.query("ROLLBACK TO SAVEPOINT missing"); }
      return [first, second, lines, missing];
    });
    assert.deepEqual(result, { ok: [true, true, 2, "42501 DONE_FOR_YOU_JOB_NOT_FOUND"] });
  });

  test("FL-DFY1: runtime can read its lines but never write the table itself", async () => {
    const { firmA } = await contexts();
    const job = await ownJob(firmA);
    for (const sql of [
      "INSERT INTO app.v2_done_for_you(tenant_id,job_id,kind,source_ref) VALUES ($1,$2,'plan_drafted','fl-dfy1:direct')",
      "UPDATE app.v2_done_for_you SET source_ref='fl-dfy1:moved' WHERE tenant_id=$1 AND job_id=$2",
      "DELETE FROM app.v2_done_for_you WHERE tenant_id=$1 AND job_id=$2",
    ]) {
      const refused = await attempt(firmA, client => client.query(sql, [firmA.tenantId, job]));
      assert.equal(refused.code, "42501", sql);
    }
    const { rows: [grants] } = await admin.query(`SELECT
      has_table_privilege('jobguard_runtime','app.v2_done_for_you','SELECT') AS can_read,
      has_function_privilege('jobguard_runtime','app.v2_record_done_for_you(uuid,uuid,text,text,integer)','EXECUTE') AS can_record,
      has_function_privilege('public','app.v2_record_done_for_you(uuid,uuid,text,text,integer)','EXECUTE') AS public_record,
      (SELECT relforcerowsecurity FROM pg_class WHERE oid='app.v2_done_for_you'::regclass) AS forced,
      (SELECT prosecdef AND pg_get_userbyid(proowner)='jobguard_migration' FROM pg_proc
        WHERE oid='app.v2_record_done_for_you(uuid,uuid,text,text,integer)'::regprocedure) AS definer`);
    assert.deepEqual(grants, { can_read: true, can_record: true, public_record: false, forced: true, definer: true });
  });

  // A line on firm A's job that stays, for the A/B read check below. The plan, price, stage and Friday tests before
  // this one also leave lines; this one makes sure of one when parts of the suite run alone.
  test("FL-DFY1: firm A has a line to prove", async () => {
    const { firmA } = await contexts();
    const job = await ownJob(firmA);
    await withTenant(runtime, firmA, db => db.$client.query(record, [firmA.tenantId, job, "plan_drafted", `fl-dfy1:proof:${job}`, null]));
  });
  const unproven = registerFirmChecks(helpers, "FL-DFY1", families);
  // Not named "... had a firm A row to prove": that name needs an FL_ROW_PARTS entry, and the line above is written in
  // every part, so this check runs in every part.
  test("FL-DFY1 firm check: firm A's own line is in the read proof", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });

  test("FL-DFY1: the migration is safe to run twice", async () => {
    const shape = async () => (await admin.query(`SELECT
      (SELECT array_agg(polname || ':' || coalesce(pg_get_expr(polqual, polrelid), '') || ':' || coalesce(pg_get_expr(polwithcheck, polrelid), '')
        ORDER BY polname) FROM pg_policy WHERE polrelid='app.v2_done_for_you'::regclass) AS policies,
      (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.v2_record_done_for_you(uuid,uuid,text,text,integer)'::regprocedure) AS writer,
      (SELECT count(*)::int FROM app.v2_done_for_you) AS lines`)).rows[0];
    const before = await shape();
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2369_v2_done_for_you.sql", import.meta.url), "utf8"));
    assert.deepEqual(await shape(), before);
  });
}
