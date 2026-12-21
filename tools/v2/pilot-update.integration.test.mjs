// PH-3: the pilot update route on an isolated real PostgreSQL cluster with the V2 server shape (port 56432, data
// directory ending /.jobguard/v2/postgres). Like pilot.integration.test.mjs it skips while a V2 launcher holds the
// port, and CI runs it after stopping the launcher (V2_PILOT_ISOLATED=1), where a busy port fails.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { deploymentMode, provisionPilot } from "./pilot-bootstrap.mjs";
import { LEDGER, checkBackup, pendingMigrations, pilotMigrationPlan, refuseSharedMigrations, unexplainedChanges, updatePilot, v2Transaction } from "./pilot-update.mjs";
import { sha256 } from "./pilot-ledger.mjs";
import { endPools } from "./test/end-pools.mjs";

const v2Port = 56432;
const password = name => `ph3-${name}-isolated-test-only-0123456789`;
const targets = {
  runtimePassword: password("runtime"),
  logins: { identity: password("identity"), actions: password("actions"), queue: password("queue"), shadow: password("shadow") },
  graphileUrl: `postgresql://jobguard_v2_queue:${password("queue")}@127.0.0.1:${v2Port}/jobguard_v2_local`,
};
const probe = (sql = "BEGIN;\nCREATE TABLE app.ph3_update_probe (id integer PRIMARY KEY);\nCOMMIT;\n") =>
  ({ kind: "v2", name: "2999_ph3_update_probe.sql", sql, sha256: sha256(sql) });
// Firm data the update must leave alone: tenants, identities, accounts, memberships and the marker.
const firmRows = async client => (await client.query(`SELECT
  (SELECT json_agg(t ORDER BY t.id) FROM control_plane.tenant t) AS tenants,
  (SELECT json_agg(u ORDER BY u.id) FROM identity.identity_user u) AS users,
  (SELECT json_agg(a ORDER BY a.id) FROM app.account a) AS accounts,
  (SELECT json_agg(m ORDER BY m.id) FROM app.membership m) AS memberships,
  (SELECT json_agg(d) FROM app.v2_deployment d) AS marker`)).rows[0];

test("PH-3 unit: the ledger comparison refuses unknown, changed and out-of-order migrations", () => {
  const entry = (kind, name, sql = name) => ({ kind, name, sql, sha256: sha256(sql) });
  const plan = [entry("common", "0001_a.sql"), entry("v2", "2001_practice_quote.sql"), entry("v2", "2400_late.sql")];
  const rows = plan.slice(0, 2).map(({ kind, name, sha256: hash }) => ({ kind, name, sha256: hash }));
  assert.deepEqual(pendingMigrations(rows, plan).map(e => e.name), ["2400_late.sql"]);
  assert.deepEqual(pendingMigrations([...rows, { ...plan[2] }], plan), []);
  assert.throws(() => pendingMigrations([...rows, { kind: "v2", name: "2500_gone.sql", sha256: "0".repeat(64) }], plan), /unknown migration/u);
  assert.throws(() => pendingMigrations([{ ...rows[0], sha256: "f".repeat(64) }, rows[1]], plan), /drift/u);
  const inserted = [plan[0], plan[1], entry("v2", "2350_inserted.sql"), plan[2]];
  assert.throws(() => pendingMigrations([...rows, { ...plan[2] }], inserted), /out of order/u);
});

test("PH-3 unit: the update needs a fresh pg_dump of jobguard_v2_local", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jobguard-ph3-backup-"));
  const missingTool = join(dir, "no-pg-restore-here");
  try {
    assert.throws(() => checkBackup(undefined), /no backup/u);
    assert.throws(() => checkBackup(join(dir, "missing.dump")), /does not exist/u);
    const text = join(dir, "text.sql");
    await writeFile(text, `-- PostgreSQL database dump\n${"x".repeat(100)}jobguard_v2_local`);
    assert.throws(() => checkBackup(text, Date.now(), undefined, missingTool), /not a pg_dump -Fc/u);
    const other = join(dir, "other.dump");
    await writeFile(other, `PGDMP${"\0".repeat(80)}jobguard_synthetic_demo`);
    assert.throws(() => checkBackup(other, Date.now(), undefined, missingTool), /not a pg_dump -Fc of jobguard_v2_local/u);
    const good = join(dir, "good.dump");
    await writeFile(good, `PGDMP${"\0".repeat(80)}jobguard_v2_local`);
    assert.equal(checkBackup(good, Date.now(), undefined, missingTool), "header", "header only where no pg_restore is installed");
    const old = new Date(Date.now() - 7 * 3600_000);
    await utimes(good, old, old);
    assert.throws(() => checkBackup(good, Date.now(), undefined, missingTool), /older than 6 hours/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("PH-3 unit: shared-schema migrations are refused, naming the V2-patched routines they redefine", () => {
  const entry = (kind, name, sql) => ({ kind, name, sql, sha256: sha256(sql) });
  const v2Patch = entry("v2", "2343_patch.sql", "SELECT pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure);");
  const lateBoth = "BEGIN; DO $v2$ BEGIN END $v2$; COMMIT;";
  const plan = [entry("common", "0900_shared.sql", "CREATE OR REPLACE FUNCTION app.lp6_session_authority(a text) RETURNS int LANGUAGE sql AS 'SELECT 1';"),
    entry("common", "2400_late.sql", lateBoth), v2Patch, entry("v2", "2400_late.sql", lateBoth)];
  assert.throws(() => refuseSharedMigrations([plan[0], plan[1], plan[3]], plan),
    /0900_shared\.sql \(redefines function:app\.lp6_session_authority, which V2 migrations patch\).*reviewed procedure/u);
  // A V2 file that also sits on the shared runner's list is not a shared-schema migration.
  refuseSharedMigrations([plan[1], plan[3]], plan);
});

test("PH-3 unit: every V2 file is applied with its ledger row in one transaction, whatever trails its COMMIT", async () => {
  const entry = sql => ({ kind: "v2", name: "2999_x.sql", sql, sha256: sha256(sql) });
  for (const sql of ["BEGIN;\nSELECT 1;\nCOMMIT;\n", "BEGIN;\nSELECT 1;\nCOMMIT;\n-- note after\n\n", "BEGIN;\nSELECT 1;\nCOMMIT; -- same line\n"]) {
    const out = v2Transaction(entry(sql));
    assert.match(out, /INSERT INTO public\.jobguard_v2_pilot_migration[^\n]*\nCOMMIT;\n$/u);
    assert.equal(out.match(/COMMIT;/gu).length, 1, sql);
  }
  assert.match(v2Transaction(entry("DO $v2$ BEGIN\n  NULL;\nEND\n$v2$;\n")), /^BEGIN;\n[\s\S]*INSERT INTO[^\n]*\nCOMMIT;\n$/u);
  assert.throws(() => v2Transaction(entry("SELECT 1;\nCOMMIT;\nSELECT 2;\n")), /controls its own transaction/u);
  const plan = await pilotMigrationPlan();
  for (const e of plan.filter(e => e.kind === "v2")) v2Transaction(e); // every V2 file of this release has a safe shape
});

test("PH-3 unit: a change to a routine or policy that no new migration names fails the firm-lock check", () => {
  const before = new Map([["function:app.lp6_session_authority(text,text,uuid)", { hash: "a", name: "lp6_session_authority" }],
    ["policy:app.job.v2_practice_firm", { hash: "b", name: "v2_practice_firm" }]]);
  const after = new Map([["function:app.lp6_session_authority(text,text,uuid)", { hash: "c", name: "lp6_session_authority" }]]);
  assert.deepEqual(unexplainedChanges(before, after, [{ sql: "CREATE TABLE app.other (id int);" }]),
    ["function:app.lp6_session_authority(text,text,uuid)", "policy:app.job.v2_practice_firm (removed)"]);
  assert.deepEqual(unexplainedChanges(before, after, [{ sql: "-- rewrites app.lp6_session_authority; drops v2_practice_firm" }]), []);
});

test("PH-3 real PostgreSQL: update applies only the new migration, keeps firm rows, is a no-op twice, refuses drift", { timeout: 900_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "jobguard-ph3-"));
  const directory = join(root, ".jobguard", "v2", "postgres");
  await mkdir(join(root, ".jobguard", "v2"), { recursive: true });
  for (const path of [root, join(root, ".jobguard"), join(root, ".jobguard", "v2")]) await chmod(path, 0o755);
  const strict = process.env.V2_PILOT_ISOLATED === "1";
  let free = false;
  for (let waited = 0; !free; waited += 2) {
    free = await freePort(v2Port, 1).catch(() => null) === v2Port;
    if (free || !strict || waited >= 60) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!free) {
    if (strict) throw new Error("port 56432 is still in use; the isolated pilot update test cannot run");
    t.skip("port 56432 is in use (a V2 launcher is running)"); return;
  }
  const superPassword = "ph3-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port: v2Port, user: "postgres", password: superPassword,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, client;
  const savedMode = process.env.JOBGUARD_ENV;
  try {
    await postgres.initialise();
    await postgres.start();
    const connection = { host: "127.0.0.1", port: v2Port, user: "postgres", password: superPassword, max: 1 };
    control = new Pool({ ...connection, database: "postgres" });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, database: "jobguard_v2_local" });
    client = await admin.connect();
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    const release = await pilotMigrationPlan();

    // A real backup, as deploy/pilot/update.sh takes it (pg_dump -Fc from the same PostgreSQL major).
    const dump = join(root, "pre-update.dump");
    const backup = () => execFileSync("pg_dump", ["--format=custom", `--file=${dump}`,
      `--dbname=postgresql://postgres:${superPassword}@127.0.0.1:${v2Port}/jobguard_v2_local`], { stdio: "pipe" });

    await t.test("the bootstrap records every migration it built the database from", async () => {
      await provisionPilot(client, targets);
      const rows = (await client.query(`SELECT kind,name,sha256 FROM ${LEDGER} ORDER BY kind,name`)).rows;
      assert.equal(rows.length, release.length);
      assert.deepEqual(pendingMigrations(rows, release), []);
      for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_worker", "jobguard_migration"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') AS allowed", [role, LEDGER])).rows[0].allowed, false, role);
      }
    });

    // Firm data the update must not touch (as P1b's first firm would add).
    await client.query("INSERT INTO control_plane.tenant(id) VALUES ('22222222-2222-4222-8222-222222222222'), ('33333333-3333-4333-8333-333333333333')");
    const before = await firmRows(client);

    await t.test("refuses without a backup, before touching anything", async () => {
      await assert.rejects(updatePilot(client, targets, { plan: [...release, probe()] }), /no backup/u);
      assert.equal((await client.query("SELECT to_regclass('app.ph3_update_probe') AS r")).rows[0].r, null);
    });

    await t.test("applies only the one new migration, in a transaction with its ledger row; firm rows unchanged", async () => {
      backup();
      const applied = await updatePilot(client, targets, { backup: dump, plan: [...release, probe()] });
      assert.deepEqual(applied, ["v2:2999_ph3_update_probe.sql"]);
      assert.ok((await client.query("SELECT to_regclass('app.ph3_update_probe') AS r")).rows[0].r);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`)).rows[0].n, release.length + 1);
      assert.deepEqual(await firmRows(client), before);
      assert.equal(await deploymentMode(client), "pilot");
    });

    await t.test("a real dump cut short is refused: the whole file is read back", async () => {
      const whole = await readFile(dump);
      const cut = join(root, "cut.dump");
      await writeFile(cut, whole.subarray(0, Math.floor(whole.length * 0.6)));
      assert.equal(checkBackup(dump), "whole");
      assert.throws(() => checkBackup(cut), /cannot be read back whole/u);
      await assert.rejects(updatePilot(client, targets, { backup: cut, plan: [...release, probe()] }), /cannot be read back whole/u);
    });

    await t.test("a second run applies nothing and changes nothing", async () => {
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      assert.deepEqual(await updatePilot(client, targets, { backup: dump, plan: [...release, probe()] }), []);
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("refuses a changed (drifted) migration, an unknown one and an out-of-order one, applying nothing", async () => {
      const ledger = (await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`)).rows[0].n;
      const extra = { kind: "v2", name: "2998_ph3_late_insert.sql", sql: "CREATE TABLE app.ph3_must_not_exist (id int);", sha256: "" };
      extra.sha256 = sha256(extra.sql);
      await assert.rejects(updatePilot(client, targets, { backup: dump,
        plan: [...release, probe("BEGIN;\nCREATE TABLE app.ph3_update_probe (id bigint PRIMARY KEY);\nCOMMIT;\n")] }), /drift/u);
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: release }), /unknown migration/u);
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: [...release, extra, probe()] }), /out of order/u);
      // A drifted database: a ledger row no longer matching this release's file.
      await client.query(`UPDATE ${LEDGER} SET sha256=$1 WHERE kind='v2' AND name='2002_v2_work_plan.sql'`, ["e".repeat(64)]);
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: [...release, probe(), extra] }), /2002_v2_work_plan.sql changed since it was applied \(drift\)/u);
      assert.equal((await client.query("SELECT to_regclass('app.ph3_must_not_exist') AS r")).rows[0].r, null);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`)).rows[0].n, ledger);
      assert.deepEqual(await firmRows(client), before);
      await client.query(`UPDATE ${LEDGER} SET sha256=$1 WHERE kind='v2' AND name='2002_v2_work_plan.sql'`,
        [release.find(e => e.kind === "v2" && e.name === "2002_v2_work_plan.sql").sha256]);
    });

    await t.test("refuses a new shared-schema migration that would replace a V2-patched routine, before any change", async () => {
      const shared = { kind: "common", name: "0999_ph3_shared_replace.sql",
        sql: "BEGIN;\nCREATE OR REPLACE FUNCTION app.lp6_session_authority(text,text,uuid) RETURNS SETOF record LANGUAGE sql AS 'SELECT NULL::record';\nCOMMIT;\n" };
      shared.sha256 = sha256(shared.sql);
      const guard = async () => (await client.query("SELECT pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure) AS d")).rows[0].d;
      const pilotCheck = await guard();
      assert.match(pilotCheck, /v2_pilot_linked_credential_allowed/u, "2343's pilot sign-in check is in place");
      const common = release.filter(e => e.kind === "common");
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: [...common, shared, ...release.filter(e => e.kind === "v2"), probe()] }),
        /0999_ph3_shared_replace\.sql \(redefines function:app\.lp6_session_authority, which V2 migrations patch\)/u);
      assert.equal(await guard(), pilotCheck);
    });

    await t.test("an update that changes a firm lock without naming it fails the firm-lock check", async () => {
      // Built by concatenation, so the routine's name never appears in the file: what the check is for.
      const sneaky = { kind: "v2", name: "2997_ph3_sneaky.sql", sql: `BEGIN;
DO $x$ BEGIN EXECUTE 'ALTER FUNCTION app.' || 'v2_is' || '_pilot() SET search_path = pg_catalog, public'; END $x$;
COMMIT;
` };
      sneaky.sha256 = sha256(sneaky.sql);
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: [...release, probe(), sneaky] }),
        /firm-lock check failed, these changed without a new migration naming them: function:app\.v2_is_pilot\(\)/u);
      await client.query("ALTER FUNCTION app.v2_is_pilot() SET search_path = pg_catalog, pg_temp");
      await client.query(`DELETE FROM ${LEDGER} WHERE kind='v2' AND name='2997_ph3_sneaky.sql'`);
    });

    await t.test("refuses a pilot database without a ledger, and outside pilot mode", async () => {
      await client.query("BEGIN");
      await client.query(`DROP TABLE ${LEDGER}`);
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: release }), /no migration ledger/u);
      await client.query("ROLLBACK");
      await assert.rejects(updatePilot(client, targets, { backup: dump, plan: release }, { JOBGUARD_ENV: "synthetic_demo" }), /requires JOBGUARD_ENV=pilot_no_charge/u);
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    await endPools(admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});
