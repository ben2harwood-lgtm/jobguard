// PH-3: the pilot update route on an isolated real PostgreSQL cluster with the V2 server shape (port 56432, data
// directory ending /.jobguard/v2/postgres). Like pilot.integration.test.mjs it skips while a V2 launcher holds the
// port, and CI runs it after stopping the launcher (V2_PILOT_ISOLATED=1), where a busy port fails.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Client, Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { deploymentMode, provisionPilot } from "./pilot-bootstrap.mjs";
import {
  BACKUP_COPY, LEDGER, LIMITS, firmSeparationProblems, migrationStatements, openTransaction, pendingMigrations, pilotMigrationPlan,
  refuseSharedMigrations, securityChanges, securitySnapshot, separationLost, splitStatements, unreviewedChanges, updatePilot, v2Transaction, withLimits,
} from "./pilot-update.mjs";
import { UPDATE_BLOCKED, UPDATE_STATE, sha256, verifyPilotLedger } from "./pilot-ledger.mjs";
import { updateHold } from "./pilot-update-gate.mjs";
import { endPools } from "./test/end-pools.mjs";
import { inviteFirstOwner } from "./pilot-operator.mjs";
import { DIAGNOSTICS, FIRM_BATCH, crossFirmProblems, pilotFirms, recordProbeBaseline, splitPending } from "./firm-lock/cross-firm-probe.mjs";
import { BACKUP_NAME, DISPOSABLE, backupName, dropDisposable, pgEnv, runTool } from "./pilot-backup.mjs";
import { RECOVER_OUTCOME, recordOutcome, recoverPilot } from "./pilot-recover.mjs";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";

const v2Port = 56432;
const password = name => `ph3-${name}-isolated-test-only-0123456789`;
const targets = {
  runtimePassword: password("runtime"),
  logins: { identity: password("identity"), actions: password("actions"), queue: password("queue"), shadow: password("shadow") },
  graphileUrl: `postgresql://jobguard_v2_queue:${password("queue")}@127.0.0.1:${v2Port}/jobguard_v2_local`,
};
const keyOf = entry => `${entry.kind}:${entry.name}`;
const migration = (name, sql) => ({ kind: "v2", name, sql, sha256: sha256(sql) });
const fixed = migration("2996_ph3_half.sql", "BEGIN;\nCREATE TABLE app.ph3_half (id int);\nCOMMIT;\n");
const probe = (sql = "BEGIN;\nCREATE TABLE app.ph3_update_probe (id integer PRIMARY KEY);\nCOMMIT;\n") => migration("2999_ph3_update_probe.sql", sql);
// Firm data the update must leave alone: tenants, identities, accounts, memberships and the marker.
const firmRows = async client => (await client.query(`SELECT
  (SELECT json_agg(t ORDER BY t.id) FROM control_plane.tenant t) AS tenants,
  (SELECT json_agg(u ORDER BY u.id) FROM identity.identity_user u) AS users,
  (SELECT json_agg(a ORDER BY a.id) FROM app.account a) AS accounts,
  (SELECT json_agg(m ORDER BY m.id) FROM app.membership m) AS memberships,
  (SELECT json_agg(d) FROM app.v2_deployment d) AS marker`)).rows[0];

test("PH-3 unit: the ledger comparison refuses unknown, changed, out-of-order and mismatched same-name migrations", () => {
  const entry = (kind, name, sql = name) => ({ kind, name, sql, sha256: sha256(sql) });
  const plan = [entry("common", "0001_a.sql"), entry("v2", "2001_practice_quote.sql"), entry("v2", "2400_late.sql")];
  const rows = plan.slice(0, 2).map(({ kind, name, sha256: hash }) => ({ kind, name, sha256: hash }));
  assert.deepEqual(pendingMigrations(rows, plan).map(e => e.name), ["2400_late.sql"]);
  assert.deepEqual(pendingMigrations([...rows, { ...plan[2] }], plan), []);
  assert.throws(() => pendingMigrations([...rows, { kind: "v2", name: "2500_gone.sql", sha256: "0".repeat(64) }], plan), /unknown migration/u);
  assert.throws(() => pendingMigrations([{ ...rows[0], sha256: "f".repeat(64) }, rows[1]], plan), /drift/u);
  const inserted = [plan[0], plan[1], entry("v2", "2350_inserted.sql"), plan[2]];
  assert.throws(() => pendingMigrations([...rows, { ...plan[2] }], inserted), /out of order/u);
  // A13.10: a new shared entry is refused outright (and order is global, not per kind).
  const lateShared = [plan[0], entry("common", "0002_new.sql"), plan[1], plan[2]];
  assert.throws(() => pendingMigrations(rows, lateShared), /new shared-schema migrations 0002_new\.sql/u);
  // A13.9: a V2 file also on the shared list is one migration only when both are the same bytes.
  const twin = [plan[0], entry("common", "2400_late.sql"), plan[1], plan[2]];
  assert.deepEqual(pendingMigrations(rows, twin).map(keyOf), ["common:2400_late.sql", "v2:2400_late.sql"]);
  const different = [plan[0], entry("common", "2400_late.sql", "a different file"), plan[1], plan[2]];
  assert.throws(() => pendingMigrations(rows, different), /share a name but not their contents/u);
  assert.throws(() => pendingMigrations([...rows, { kind: "common", name: "2400_late.sql", sha256: plan[2].sha256 }], twin),
    /common:2400_late\.sql is recorded but its V2 entry is not/u);
});

test("PH-3 unit (Q8): the client tools connect by environment only, are killed at their time limit, and the dump is named by the updater", async () => {
  const env = pgEnv("postgresql://jobguard_v2_admin:p%40ss@postgres:5432/jobguard_v2_local?sslmode=disable", { database: "x", application: "jobguard-pilot-update" });
  assert.deepEqual({ ...env, PATH: undefined }, { PATH: undefined, PGHOST: "postgres", PGPORT: "5432", PGUSER: "jobguard_v2_admin", PGPASSWORD: "p@ss",
    PGDATABASE: "x", PGCONNECT_TIMEOUT: "30", PGAPPNAME: "jobguard-pilot-update", PGSSLMODE: "disable" });
  assert.equal(backupName(new Date("2026-12-27T02:03:04.567Z")), "pre-update-20261227T020304Z.dump");
  assert.match(backupName(), BACKUP_NAME);
  const started = Date.now();
  await assert.rejects(runTool("sleep", ["30"], { env: { PATH: process.env.PATH }, timeoutMs: 500 }), /sleep did not finish within 1 s and was stopped/u);
  assert.ok(Date.now() - started < 5_000, "killed at the limit");
  await assert.rejects(runTool("sh", ["-c", "echo boom >&2; exit 3"], { env: { PATH: process.env.PATH }, timeoutMs: 5_000 }), /sh failed \(exit 3\): boom/u);
});

test("PH-3 unit: shared-schema migrations are refused, naming the V2-patched routines they redefine", () => {
  const entry = (kind, name, sql) => ({ kind, name, sql, sha256: sha256(sql) });
  const v2Patch = entry("v2", "2343_patch.sql", "SELECT pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure);");
  const lateBoth = "BEGIN; DO $v2$ BEGIN END $v2$; COMMIT;";
  const plan = [entry("common", "0900_shared.sql", "CREATE OR REPLACE FUNCTION app.lp6_session_authority(a text) RETURNS int LANGUAGE sql AS 'SELECT 1';"),
    entry("common", "2400_late.sql", lateBoth), v2Patch, entry("v2", "2400_late.sql", lateBoth)];
  assert.throws(() => refuseSharedMigrations([plan[0], plan[1], plan[3]], plan),
    /0900_shared\.sql \(redefines function:app\.lp6_session_authority, which V2 migrations patch\).*reviewed procedure/u);
  // A V2 file that also sits on the shared runner's list, byte for byte, is not a shared-schema migration...
  refuseSharedMigrations([plan[1], plan[3]], plan);
  // ...but a shared file that only shares the V2 file's name is (A13.9).
  const impostor = entry("common", "2400_late.sql", "CREATE TABLE app.not_the_v2_file (id int);");
  assert.throws(() => refuseSharedMigrations([impostor, plan[3]], [plan[0], impostor, v2Patch, plan[3]]), /new shared-schema migrations 2400_late\.sql/u);
});

test("PH-3 unit: transaction control is read like SQL; exactly one BEGIN first and one COMMIT last, or none", async () => {
  const entry = sql => migration("2999_x.sql", sql);
  for (const sql of ["BEGIN;\nSELECT 1;\nCOMMIT;\n", "BEGIN;\nSELECT 1;\nCOMMIT;\n-- note after\n\n", "BEGIN;\nSELECT 1;\nCOMMIT; -- same line\n",
    "-- header\nBEGIN ISOLATION LEVEL SERIALIZABLE;\nSELECT 1;\nEND;\n", "BEGIN;\nSELECT 'COMMIT;' AS text, $$ COMMIT; $$ AS body;\n/* COMMIT; */\nCOMMIT;\n"]) {
    const out = v2Transaction(entry(sql));
    assert.match(out, /INSERT INTO public\.jobguard_v2_pilot_migration[^\n]*\nCOMMIT;\n$/u, sql);
    assert.equal(splitStatements(out).filter(s => /^(?:COMMIT|END)\b/iu.test(s.code)).length, 1, sql);
    assert.equal(splitStatements(openTransaction(entry(sql))).filter(s => /^(?:COMMIT|END)\b/iu.test(s.code)).length, 0, sql);
  }
  // No control at all: wrapped, and a COMMIT inside a DO body is the body's own business (it fails at run time).
  assert.match(v2Transaction(entry("DO $v2$ BEGIN\n  COMMIT;\nEND\n$v2$;\n")), /^BEGIN;\n[\s\S]*INSERT INTO[^\n]*\nCOMMIT;\n$/u);
  for (const sql of [
    "SELECT 1;\nCOMMIT;\nSELECT 2;\n",                                   // a COMMIT part-way
    "BEGIN;\nSELECT 1;\nCOMMIT;\nSELECT 2;\n",                           // work after the COMMIT
    "BEGIN;\nSELECT 1;\nCOMMIT;\nBEGIN;\nSELECT 2;\nCOMMIT;\n",          // two transactions
    "BEGIN;\nSAVEPOINT a;\nSELECT 1;\nCOMMIT;\n",                        // savepoints
    "BEGIN;\nSELECT 1;\nROLLBACK;\n",                                    // ends without committing
    "begin;\nselect 1;\ncommit and chain;\n",                            // chains a second transaction
    "BEGIN;\nCREATE FUNCTION app.f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;\nCOMMIT;\n",
    "SELECT 1;\nEND;\n",
  ]) assert.throws(() => openTransaction(entry(sql)), /controls its own transaction/u, sql);
  // Q1 A13.4: a line comment ends at a carriage return too, as in PostgreSQL, so a COMMIT after one is seen.
  for (const sql of ["BEGIN;\nCREATE TABLE app.a (id int);\n-- note\rCOMMIT;\nCREATE TABLE app.b (id int);\nCOMMIT;\n",
    "CREATE TABLE app.a (id int); -- note\rCOMMIT;\nCREATE TABLE app.b (id int);\n"]) {
    assert.throws(() => openTransaction(entry(sql)), /controls its own transaction/u, JSON.stringify(sql));
  }
  // The statements run one at a time, exactly as written, without the file's own BEGIN and COMMIT.
  assert.deepEqual(migrationStatements(entry("-- head\nBEGIN;\nSELECT 1; -- one\r\nSELECT $$;$$;\nCOMMIT;\n")).map(t => t.trim()),
    ["SELECT 1", "-- one\r\nSELECT $$;$$"]);
  assert.deepEqual(migrationStatements(entry("SELECT 1;\nSELECT 2;")).map(t => t.trim()), ["SELECT 1", "SELECT 2"]);
  assert.throws(() => openTransaction(entry("SELECT $x$ never closed;\n")), /can't be read safely \(unterminated dollar-quoted body\)/u);
  assert.throws(() => openTransaction(entry("SELECT 'open;\nCOMMIT;\n")), /unterminated string/u);
  const plan = await pilotMigrationPlan();
  for (const e of plan.filter(e => e.kind === "v2")) openTransaction(e); // every V2 file of this release has a safe shape
});

test("PH-3 unit: the security comparison sees additions, changes and removals, and only an exact reviewed result passes", () => {
  const before = new Map([["function:app.lp6_session_authority(text,text,uuid)", "a"], ["policy:app.job.v2_practice_firm", "b"]]);
  const after = new Map([["function:app.lp6_session_authority(text,text,uuid)", "c"], ["policy:app.job.ph3_open", "d"]]);
  const changes = securityChanges(before, after);
  assert.deepEqual(changes, [{ key: "function:app.lp6_session_authority(text,text,uuid)", hash: "c" },
    { key: "policy:app.job.ph3_open", hash: "d" }, { key: "policy:app.job.v2_practice_firm", hash: null }]);
  assert.deepEqual(unreviewedChanges(changes, {}), changes, "naming nothing reviews nothing (comments in the SQL never count)");
  assert.deepEqual(unreviewedChanges(changes, { "function:app.lp6_session_authority(text,text,uuid)": "c",
    "policy:app.job.ph3_open": "d", "policy:app.job.v2_practice_firm": null }), []);
  assert.deepEqual(unreviewedChanges(changes, { "function:app.lp6_session_authority(text,text,uuid)": "other",
    "policy:app.job.ph3_open": "d", "policy:app.job.v2_practice_firm": null }).map(c => c.key), ["function:app.lp6_session_authority(text,text,uuid)"]);
  // Q1: server-wide objects (roles, memberships, per-role settings) are never allowed, even with an exact review.
  const cluster = [{ key: "role:jobguard_runtime", hash: "e" }, { key: "member:pg_read_all_data>jobguard_runtime", hash: "f" },
    { key: "role-setting:jobguard_runtime:*", hash: "g" }];
  assert.deepEqual(unreviewedChanges(cluster, Object.fromEntries(cluster.map(({ key, hash }) => [key, hash]))), cluster);
});

test("PH-3 unit (Q9): firm separation is compared in full: every lock and cross finding, and structural or pending ones that are new or more", () => {
  const had = { structural: ["app.a: PUBLIC has SELECT"], crossPending: ["app.p: x (pending FL-9)"], pendingTotal: 1 };
  const now = (extra = {}) => ({ locks: [], cross: [], structural: [...had.structural], crossPending: [...had.crossPending], pendingTotal: 1, ...extra });
  assert.deepEqual(separationLost(now(), had), []);
  // A new structural finding past any count of earlier ones is still seen (round 4 kept the first 200).
  const many = Array.from({ length: 250 }, (_, i) => `app.t${String(i).padStart(3, "0")}: PUBLIC has SELECT`);
  assert.deepEqual(separationLost(now({ structural: [...many, "app.zzz: PUBLIC has SELECT"] }), { ...had, structural: many }), ["app.zzz: PUBLIC has SELECT"]);
  assert.deepEqual(separationLost(now({ crossPending: [...had.crossPending, "app.q: y (pending FL-9)"], pendingTotal: 2 }), had),
    ["app.q: y (pending FL-9)", "cross-firm probe: 2 pending finding(s), 1 before"]);
  assert.deepEqual(separationLost(now({ locks: ["app.job: no lock"], cross: ["app.job: firm a reads 1 row(s) another firm owns"] }), had),
    ["app.job: no lock", "app.job: firm a reads 1 row(s) another firm owns"]);
});

test("PH-3 unit (Q11): a firm reading, changing or removing another firm's rows is never pending, whatever slice names the table", () => {
  const waiting = new Map([["app.slow", "FL-9"]]);
  const { real, pending } = splitPending(["app.slow: firm aaaa reads 2 row(s) another firm owns", "app.slow: firm aaaa could update 1 row(s) another firm owns",
    "app.slow: firm aaaa could delete 1 row(s) another firm owns", "app.slow: update probe failed for firm aaaa: x", "app.fast: firm aaaa reads 1 row(s) another firm owns"], waiting);
  assert.deepEqual(real.done(), ["app.slow: firm aaaa reads 2 row(s) another firm owns", "app.slow: firm aaaa could update 1 row(s) another firm owns",
    "app.slow: firm aaaa could delete 1 row(s) another firm owns", "app.fast: firm aaaa reads 1 row(s) another firm owns"]);
  assert.deepEqual(pending.done(), ["app.slow: update probe failed for firm aaaa: x (pending FL-9)"]);
});

test("PH-3 unit: connections the update doesn't open itself carry the lock and statement limits", async () => {
  const parsed = new Client({ connectionString: withLimits("postgresql://q:p@127.0.0.1:5432/jobguard_v2_local") }).connectionParameters;
  assert.equal(parsed.options, "-c lock_timeout=30s -c statement_timeout=15min");
  assert.equal(parsed.application_name, "jobguard-pilot-update", "named, so update.sh can end what a stopped updater leaves");
});

test("PH-3 real PostgreSQL: update applies only reviewed, checked migrations; failures hold until the backup is restored", { timeout: 1_500_000 }, async t => {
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
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined,
    // As deploy/pilot/compose.yml (review Q12): the update's write watch is a logical replication slot.
    postgresFlags: ["-c", "wal_level=logical", "-c", "max_slot_wal_keep_size=2GB"] });
  let control, admin, client, identityPool;
  const savedMode = process.env.JOBGUARD_ENV;
  const connection = { host: "127.0.0.1", port: v2Port, user: "postgres", password: superPassword };
  const url = name => `postgresql://postgres:${superPassword}@127.0.0.1:${v2Port}/${name}`;
  try {
    await postgres.initialise();
    await postgres.start();
    control = new Pool({ ...connection, database: "postgres", max: 1 });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
    client = await admin.connect();
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    const release = await pilotMigrationPlan();
    const systemId = (await control.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;

    // Review Q8 A13.5/A13.6: the updater takes, restores and checks its own pre-update dump; each update here gets a
    // new folder for it (deploy/pilot/backups on the host), and the recovery reads the latest one.
    const liveUrl = url("jobguard_v2_local");
    let dumpDir;
    const newDumpDir = async () => { dumpDir = await mkdtemp(join(root, "backups-")); await chmod(dumpDir, 0o700); return dumpDir; };
    const openCopy = async () => { const other = new Client({ ...connection, database: BACKUP_COPY }); await other.connect(); return other; };
    const openDatabase = async name => { const other = new Client({ ...connection, database: name }); await other.connect(); return other; };
    // A stand-in for pg_dump or pg_restore (tools option): a small Node script around the real one.
    const tool = async (name, body) => {
      const file = join(root, name);
      await writeFile(file, `#!${process.execPath}\nimport { execFileSync } from "node:child_process";\nimport { readFileSync, writeFileSync } from "node:fs";\n` +
        `const args = process.argv.slice(2);\nconst db = (args.find(a => a.startsWith("--dbname=")) ?? "").slice(9);\n${body}\n`);
      await chmod(file, 0o755);
      return file;
    };
    // pg_restore as usual, then one SQL statement on the database it restored into.
    const restoreThen = sql => `execFileSync("pg_restore", args, { stdio: "inherit" });\nexecFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-qd", db, "-c", ${JSON.stringify(sql)}], { stdio: "inherit" });`;
    // A reviewer's entry for a migration: the security objects it changes and their exact results, found by running
    // it in a transaction that is rolled back (what a reviewer copies from the update's refusal message).
    const reviews = {};
    const review = async entry => {
      await client.query("BEGIN");
      try {
        const was = await securitySnapshot(client);
        await client.query(openTransaction(entry));
        const objects = Object.fromEntries(securityChanges(was, await securitySnapshot(client)).map(({ key, hash }) => [key, hash]));
        reviews[entry.name] = { sha256: entry.sha256, objects };
      } finally { await client.query("ROLLBACK"); }
    };
    // The recovery reads the folder of the latest update that got as far as taking its dump.
    const update = async (plan, options = {}) => {
      const dir = await mkdtemp(join(root, "backups-"));
      await chmod(dir, 0o700);
      return updatePilot(client, targets, { backupDir: dir, databaseUrl: liveUrl, openCopy, plan, allowlist: reviews, ...options,
        onBackup: name => { dumpDir = dir; options.onBackup?.(name); } });
    };
    const exists = async relation => (await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [relation])).rows[0].present;
    const ledgerCount = async () => (await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`)).rows[0].n;
    const lastState = async () => (await client.query(`SELECT state FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`)).rows[0]?.state ?? null;
    // The start gate as the apps see it. Review Q9: while the write freeze holds, the runtime login can't connect at
    // all (too many connections for database, 53300); then the gate is read by the admin login and said so.
    const runtimeHold = async () => {
      const runtime = new Client({ host: "127.0.0.1", port: v2Port, user: "jobguard_runtime", password: targets.runtimePassword, database: "jobguard_v2_local" });
      try { await runtime.connect(); } catch (error) {
        await runtime.end().catch(() => undefined);
        if (error.code !== "53300") throw error;
        return `write freeze; ${(await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked}`;
      }
      try { return await updateHold(runtime); } finally { await runtime.end(); }
    };
    const runtimeConnects = async (name = "jobguard_v2_local") => {
      const runtime = new Client({ host: "127.0.0.1", port: v2Port, user: "jobguard_runtime", password: targets.runtimePassword, database: name });
      try { await runtime.connect(); return true; } catch (error) { if (error.code === "53300") return false; throw error; }
      finally { await runtime.end().catch(() => undefined); }
    };
    // The recovery (deploy/pilot/recover.sh, runbook section 5): this process's own connections to the live database
    // are closed first, as the apps are stopped, and opened again on the recovered one.
    let recoveries = 0;
    const recover = async (options = {}) => {
      client?.release(); client = undefined;
      await endPools(admin, identityPool); admin = undefined; identityPool = undefined;
      try {
        return await recoverPilot(control, { backupDir: dumpDir, databaseUrl: liveUrl, openDatabase,
          when: new Date(Date.UTC(2027, 0, 1) + (recoveries += 1) * 1000), ...options });
      } finally {
        admin = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
        client = await admin.connect();
      }
    };
    // Review Q12: the update's write watch (a logical slot) exists only while an update holds.
    const watchSlots = async () => (await control.query("SELECT count(*)::int AS n FROM pg_replication_slots WHERE slot_name = 'jobguard_pilot_write_watch'")).rows[0].n;
    // The update's own connection, once a test has had it ended: a new one in its place.
    const replaceClient = async () => { client?.release(true); client = await admin.connect(); };
    // A recovery whose kept failed database isn't needed by the test (dropped to save disk).
    const restore = async () => { const done = await recover(); await control.query(`DROP DATABASE ${done.failed}`); return done; };

    await t.test("the bootstrap records every migration, checks the ledger exactly, and opens the start gate", async () => {
      await provisionPilot(client, targets);
      const rows = (await client.query(`SELECT kind,name,sha256 FROM ${LEDGER} ORDER BY kind,name`)).rows;
      assert.equal(rows.length, release.length);
      assert.deepEqual(pendingMigrations(rows, release), []);
      for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_worker", "jobguard_migration"]) {
        for (const table of [LEDGER, UPDATE_STATE]) {
          assert.equal((await client.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE') AS allowed", [role, table])).rows[0].allowed, false, `${role} ${table}`);
        }
      }
      assert.equal(await runtimeHold(), null, "the runtime login can read the gate, and nothing holds the apps");
      // A13.11: a ledger that disagrees with the release (a stale row from a part-finished bootstrap) is refused.
      await client.query("BEGIN");
      await client.query(`UPDATE ${LEDGER} SET sha256=$1 WHERE kind='v2' AND name='2002_v2_work_plan.sql'`, ["e".repeat(64)]);
      await assert.rejects(verifyPilotLedger(client, release), /v2:2002_v2_work_plan\.sql missing or changed/u);
      await client.query("ROLLBACK");
      await verifyPilotLedger(client, release);
      const firms = await firmSeparationProblems(client);
      assert.deepEqual(firms.locks, [], "the firm-lock guard passes on a bootstrapped pilot");
      await review(probe());
      await review(fixed);
      assert.deepEqual(Object.keys(reviews[probe().name].objects), ["relation:app.ph3_update_probe"], "a new table is a reviewed security change");
    });

    await t.test("Q1 A13.3: two pilot firms, each signed in with a job, can't reach each other through the runtime login", async () => {
      // P1b's own path: the operator invites each first owner, the owner signs in with the emailed code (captured
      // here), and the session enters linked practice, which gives the firm the credential the app binds with.
      identityPool = new Pool({ ...connection, database: "jobguard_v2_local", max: 2, options: "-c role=jobguard_identity" });
      identityPool.on("error", () => undefined); // its idle sessions are ended by the next update's write freeze
      const codes = new Map();
      let clock = Date.now();
      const email = { assertRecipient() {}, async deliver(message) { codes.set(message.email, message.code); return { environment: message.environment, externalActions: 1 }; } };
      const provider = new PersistedAuthProvider(new IdentityRepository(identityPool), "ph3-isolated-code-key-0123456789abcdef", email, "pilot_no_charge", () => clock);
      for (const [name, address] of [["Ph3 Builders A", "owner@ph3-a.example"], ["Ph3 Builders B", "owner@ph3-b.example"]]) {
        const { invitationId } = await inviteFirstOwner(client, name, address);
        clock += 61_000;
        await provider.requestCode({ email: address, purpose: "invitation", invitationId, ip: "198.51.100.7" });
        const session = await provider.verifyCode(address, "invitation", codes.get(address), invitationId);
        const credential = randomBytes(32).toString("hex");
        await identityPool.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)",
          [provider.digest(`session:${session.sessionToken}`), credential, { version: "linked-practice-company.v1", action: "enter" }, null]);
        // The job row is a fixture: written with triggers off (the app's job doors need a command permit), it is
        // only there for each firm to see through its own binding.
        // A linked firm's jobs carry its owner digest (app.current_firm_profile_key() is 'practice:' || it).
        const { rows: [link] } = await client.query("SELECT owner_digest FROM control_plane.identity_practice_credential WHERE token_digest = $1", [credential]);
        await client.query("BEGIN; SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.job(id, tenant_id, title, practice_session_digest, practice_scenario)
          VALUES ($1, '11111111-1111-4111-8111-111111111111', $2, $3, 'home')`, [randomUUID(), `${name} kitchen`, link.owner_digest]);
        await client.query("COMMIT");
      }
      const firms = await pilotFirms(client);
      assert.equal(firms.length, 2, "both firms are found");
      const [a, b] = firms;
      const policy = async using => client.query(`DROP POLICY v2_practice_firm ON app.job;
        CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime USING (${using})`);
      const job = async (owner, extra = {}) => {
        const id = randomUUID();
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.job(id, tenant_id, title, practice_session_digest, practice_scenario, provenance)
          VALUES ($1, '11111111-1111-4111-8111-111111111111', $2, $3, $4, $5)`,
        [id, extra.title ?? "fixture", owner, owner ? "home" : null, extra.provenance ?? "system_generated_quote"]);
        await client.query("SET LOCAL session_replication_role = origin");
        return id;
      };
      // An imported job: no digest of its own, owned through the job it was imported from (job_import_v3).
      const imported = async source => {
        const id = await job(null, { provenance: "imported", title: "imported fixture" });
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.job_import_v3(tenant_id, id, job_id, source_job_id, session_digest, command_id, public_request_hash, fixture_id,
            snapshot, result, meter_exclusion_id, meter_reason, counted_places)
          VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, $3, 'fixture', $4, $5, 'fictional-extension-v3', '{"lifecyclePoint":"invoiced"}', '{}', $6, 'imported_at_invoiced_stage', 0)`,
        [randomUUID(), id, source, randomUUID(), "a".repeat(64), randomUUID()]);
        await client.query("SET LOCAL session_replication_role = origin");
        return id;
      };
      const ownJob = async firm => (await client.query("SELECT id FROM app.job WHERE practice_session_digest = $1 LIMIT 1", [firm.owner])).rows[0].id;
      // Every result the probe reads, to show its memory doesn't grow with the data (review Q7, Q8).
      let largest = 0;
      const counted = { query: async (...args) => { const result = await client.query(...args); largest = Math.max(largest, result.rows?.length ?? 0); return result; } };
      await client.query("BEGIN");
      try {
        const clean = await crossFirmProblems(client);
        assert.deepEqual(clean.problems, []);
        assert.deepEqual(clean.coverage, { firms: 2, bound: 2, unattributedJobs: 0 }, "both firms bound, each sees exactly its own job");
        // Review Q7: a firm whose sign-in has expired or was revoked is still probed (its data still needs separating).
        await client.query("SAVEPOINT expired");
        await client.query("UPDATE control_plane.practice_session SET expires_at = clock_timestamp() - interval '1 day', revoked_at = clock_timestamp()");
        await client.query("UPDATE identity.session SET revoked_at = clock_timestamp()");
        assert.deepEqual((await crossFirmProblems(client)).coverage, { firms: 2, bound: 2, unattributedJobs: 0 });
        assert.equal((await pilotFirms(client)).length, 2, "firms with expired sign-ins are still listed");
        await client.query("ROLLBACK TO SAVEPOINT expired");
        // The probe is not blind: with app.job's firm lock gone, each firm reads the other's job.
        await client.query("SAVEPOINT open");
        await client.query("DROP POLICY v2_practice_firm ON app.job");
        const open = await crossFirmProblems(client);
        assert.ok(open.problems.includes(`app.job: ${a.name} reads 1 row(s) another firm owns`), open.problems.join(" | "));
        await client.query("ROLLBACK TO SAVEPOINT open");
        // Review Q7: one-way access is caught too.
        await client.query("SAVEPOINT oneway");
        await policy(`app.current_firm_profile_key() = 'practice:${a.owner}'`);
        const oneWay = await crossFirmProblems(client);
        assert.ok(oneWay.problems.includes(`app.job: ${a.name} reads 1 row(s) another firm owns`), oneWay.problems.join(" | "));
        assert.ok(oneWay.problems.includes(`app.job: ${b.name} sees 0 of the 1 job(s) it owns`), oneWay.problems.join(" | "));
        await client.query("ROLLBACK TO SAVEPOINT oneway");
        // Review Q8: an imported job with no digest belongs to the firm it was imported from. B's imported job is
        // B's, B sees it, and A doesn't: clean. When a policy lets A see it too, the probe says so (the round 3 probe
        // skipped every job without a digest, so it passed this).
        await client.query("SAVEPOINT imported");
        await imported(await ownJob(b));
        const owned = await crossFirmProblems(client);
        assert.deepEqual(owned.problems, [], "an imported job traced to its firm is clean");
        assert.deepEqual(owned.coverage, { firms: 2, bound: 2, unattributedJobs: 0 });
        await policy(`CASE WHEN practice_session_digest IS NOT NULL THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest ELSE true END`);
        const leaked = await crossFirmProblems(client);
        assert.ok(leaked.problems.includes(`app.job: ${a.name} reads 1 row(s) another firm owns`), leaked.problems.join(" | "));
        await client.query("ROLLBACK TO SAVEPOINT imported");
        // Review Q8: a job that traces to no firm (no digest, no import chain) can't be judged, so it is a problem.
        await client.query("SAVEPOINT orphan");
        await job(null);
        const orphan = await crossFirmProblems(client);
        assert.ok(orphan.problems.includes("app.job: 1 job(s) trace to no firm (no owner digest, and no import chain to one), so their separation can't be shown"), orphan.problems.join(" | "));
        assert.equal(orphan.coverage.unattributedJobs, 1);
        await client.query("ROLLBACK TO SAVEPOINT orphan");
        // Review Q8: bounded memory in jobs AND in owners: 3,000 more jobs for A, and 3,000 owners with a job each and
        // no sign-in. No result the probe reads grows with them; the messages are capped and every finding counted.
        await client.query("SAVEPOINT many");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.job(id, tenant_id, title, practice_session_digest, practice_scenario)
          SELECT gen_random_uuid(), '11111111-1111-4111-8111-111111111111', 'bulk ' || g, $1, 'home' FROM generate_series(1, 3000) g`, [a.owner]);
        await client.query(`INSERT INTO app.job(id, tenant_id, title, practice_session_digest, practice_scenario)
          SELECT gen_random_uuid(), '11111111-1111-4111-8111-111111111111', 'owner ' || g, encode(sha256(('owner ' || g)::bytea), 'hex'), 'home' FROM generate_series(1, 3000) g`);
        await client.query("SET LOCAL session_replication_role = origin");
        const { rows: [{ tables }] } = await client.query("SELECT count(*)::int AS tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app'");
        const many = await crossFirmProblems(counted);
        assert.equal(many.problems.length, DIAGNOSTICS + 1, "the messages are capped, with one line saying how many in all");
        assert.match(many.problems.at(-1), /3000 in all/u);
        assert.equal(many.totals.problems, 3000, "every owner without a sign-in is counted");
        assert.ok(largest <= Math.max(tables, DIAGNOSTICS, FIRM_BATCH), `the probe read a result of ${largest} rows`);
        await client.query("ROLLBACK TO SAVEPOINT many");
      } finally { await client.query("ROLLBACK"); }

      // Review Q8: lost coverage is compared by identity with a recorded baseline, not by totals. Before: job X has no
      // owner (one unattributed job), A owns job Y. After: X is given to A and Y loses its owner. The totals are the
      // same (one unattributed job, two firms bound), so the round 3 count comparison passed this; the identity
      // comparison sees that Y no longer traces to A. A firm that could be probed and no longer can is seen the same way.
      // Review Q9: a child table whose rows are followed by their own key: each firm sees its own job's rows.
      await client.query("BEGIN");
      const x = await job(null);
      const [ja, jb] = [await ownJob(a), await ownJob(b)];
      const jb2 = await job(b.owner, { title: "B second" });
      await client.query(`CREATE TABLE app.ph3_child (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, job_id uuid);
        ALTER TABLE app.ph3_child ENABLE ROW LEVEL SECURITY; ALTER TABLE app.ph3_child FORCE ROW LEVEL SECURITY;
        CREATE POLICY ph3_child_job ON app.ph3_child TO jobguard_runtime USING (EXISTS (SELECT FROM app.job j WHERE j.id = job_id));
        GRANT SELECT, INSERT, UPDATE, DELETE ON app.ph3_child TO jobguard_runtime`);
      // Review Q11: a composite key whose parts hold the old separator ('a/b' + 'c' and 'a' + 'b/c').
      await client.query(`CREATE TABLE app.ph3_pair (k1 text, k2 text, tenant_id uuid NOT NULL, job_id uuid, PRIMARY KEY (k1, k2));
        ALTER TABLE app.ph3_pair ENABLE ROW LEVEL SECURITY; ALTER TABLE app.ph3_pair FORCE ROW LEVEL SECURITY;
        CREATE POLICY ph3_pair_job ON app.ph3_pair TO jobguard_runtime USING (EXISTS (SELECT FROM app.job j WHERE j.id = job_id));
        GRANT SELECT, INSERT, UPDATE, DELETE ON app.ph3_pair TO jobguard_runtime`);
      await client.query(`INSERT INTO app.ph3_pair VALUES ('a/b', 'c', '11111111-1111-4111-8111-111111111111', $1), ('a', 'b/c', '11111111-1111-4111-8111-111111111111', $1)`, [ja]);
      const [ca, cb] = [randomUUID(), randomUUID()];
      await client.query(`INSERT INTO app.ph3_child VALUES ($1, '11111111-1111-4111-8111-111111111111', $2), ($3, '11111111-1111-4111-8111-111111111111', $4)`, [ca, ja, cb, jb]);
      await client.query("COMMIT");
      try {
        const before = await recordProbeBaseline(client);
        assert.equal(before.coverage.unattributedJobs, 1);
        await client.query("BEGIN");
        try {
          const y = await ownJob(a);
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("UPDATE app.job SET practice_session_digest = $1, practice_scenario = 'home' WHERE id = $2", [a.owner, x]);
          await client.query("UPDATE app.job SET practice_session_digest = NULL, practice_scenario = NULL WHERE id = $1", [y]);
          await client.query("SET LOCAL session_replication_role = origin");
          const moved = await crossFirmProblems(client);
          assert.equal(moved.coverage.unattributedJobs, before.coverage.unattributedJobs, "the totals did not change");
          assert.ok(moved.problems.includes("app.job: 1 row(s) no longer trace to the firm that owned them before"), moved.problems.join(" | "));
          await client.query("SAVEPOINT unbound");
          await client.query("DELETE FROM control_plane.identity_practice_credential WHERE owner_digest = $1", [b.owner]);
          const unbound = await crossFirmProblems(client);
          assert.ok(unbound.problems.includes(`cross-firm probe: 1 firm(s) that could be probed before can no longer be (firm ${b.owner.slice(0, 8)})`), unbound.problems.join(" | "));
          assert.ok(unbound.problems.includes(`firm ${b.owner.slice(0, 8)}: owns 2 job(s) but has no linked sign-in to probe as`), unbound.problems.join(" | "));
        } finally { await client.query("ROLLBACK"); }
        assert.deepEqual((await crossFirmProblems(client)).problems.filter(text => text.startsWith("app.ph3_")), [], "the child rows start clean");
        // Review Q9: B's child row moved onto A's job. Both job keys are still there with their owners, and A now
        // reads the row as its own, so only following the row itself shows it changed firm (the round 4 probe keyed
        // child rows by their job, so it passed this).
        const changed = async (sql, params, expected) => {
          await client.query("BEGIN");
          try {
            await client.query(sql, params);
            const after = await crossFirmProblems(client);
            assert.ok(after.problems.includes(expected), after.problems.join(" | "));
          } finally { await client.query("ROLLBACK"); }
        };
        await changed("UPDATE app.ph3_child SET job_id = $1 WHERE id = $2", [ja, cb], "app.ph3_child: 1 row(s) no longer trace to the firm that owned them before");
        await changed("UPDATE app.ph3_child SET job_id = $1 WHERE id = $2", [jb2, cb], "app.ph3_child: 1 row(s) moved to another job");
        // A row that disappears (or stops naming a job) can't drop out of the comparison: the round 4 inner join did.
        await changed("DELETE FROM app.ph3_child WHERE id = $1", [cb], "app.ph3_child: 1 row(s) a firm owned before are gone or no longer name a job");
        await changed("UPDATE app.ph3_child SET job_id = NULL WHERE id = $1", [ca], "app.ph3_child: 1 row(s) a firm owned before are gone or no longer name a job");
        // Review Q11: two composite keys that joined text would read the same; one deleted is still seen.
        await changed("DELETE FROM app.ph3_pair WHERE k1 = 'a' AND k2 = 'b/c'", undefined, "app.ph3_pair: 1 row(s) a firm owned before are gone or no longer name a job");
        await changed(`SET LOCAL session_replication_role = replica; DELETE FROM app.job WHERE id = '${jb2}'`, undefined, "app.job: 1 row(s) a firm owned before are gone or no longer name a job");
      } finally {
        await client.query("DROP TABLE IF EXISTS pg_temp.cross_firm_base_owner, pg_temp.cross_firm_base_firm");
        await client.query("BEGIN; SET LOCAL session_replication_role = replica");
        await client.query("DROP TABLE app.ph3_child, app.ph3_pair");
        await client.query("DELETE FROM app.job WHERE id = ANY($1)", [[x, jb2]]);
        await client.query("COMMIT");
      }
    });

    // Firm data the update must not touch (as P1b's first firm would add).
    await client.query("INSERT INTO control_plane.tenant(id) VALUES ('22222222-2222-4222-8222-222222222222'), ('33333333-3333-4333-8333-333333333333')");
    const before = await firmRows(client);

    await t.test("refuses without a backup folder or database address, before touching anything", async () => {
      await assert.rejects(updatePilot(client, targets, { plan: [...release, probe()], openCopy, allowlist: {} }), /no backup folder/u);
      await assert.rejects(update([...release, probe()], { databaseUrl: undefined }), /no database address for the pre-update dump/u);
      assert.equal(await exists("app.ph3_update_probe"), false);
      assert.equal(await lastState(), null);
    });

    await t.test("Q8 A13.5/A13.6: the updater restores its own dump; one that doesn't restore whole, a restore of another file, or a copy that differs is refused", async () => {
      const untouched = async () => {
        assert.equal(await exists("app.ph3_update_probe"), false);
        assert.equal(await lastState(), null);
      };
      // A dump cut short on its way to pg_restore (to a fifth: a pilot dump is mostly its table of contents, and a
      // cut that leaves every entry and its data still restores the whole database, which the comparison below would
      // then show): the single-transaction restore fails, nothing runs.
      const cut = await tool("restore-cut.mjs", `const file = args.at(-1); const bytes = readFileSync(file);
writeFileSync(file + ".cut", bytes.subarray(0, Math.floor(bytes.length * 0.2)));
execFileSync("pg_restore", [...args.slice(0, -1), file + ".cut"], { stdio: "inherit" });`);
      await assert.rejects(update([...release, probe()], { tools: { pgRestore: cut } }), /the pre-update dump pre-update-\d{8}T\d{6}Z\.dump does not restore whole \(restore-cut\.mjs failed/u);
      await untouched();
      // Another file restored in its place (an older real dump of this server): its copy no longer holds the live data.
      const older = join(root, "older.dump");
      execFileSync("pg_dump", ["--format=custom", `--file=${older}`, `--dbname=${liveUrl}`], { stdio: "pipe" });
      await client.query("INSERT INTO control_plane.tenant(id) VALUES ('44444444-4444-4444-8444-444444444444')");
      const other = await tool("restore-other.mjs", `execFileSync("pg_restore", [...args.slice(0, -1), ${JSON.stringify(older)}], { stdio: "inherit" });`);
      await assert.rejects(update([...release, probe()], { tools: { pgRestore: other } }), /restored backup does not hold the live data \(control_plane\.tenant/u);
      await client.query("DELETE FROM control_plane.tenant WHERE id = '44444444-4444-4444-8444-444444444444'");
      await untouched();
      // Q1 A13.6: the same rows are not enough; the copy must have the live database's structure and security too.
      const extra = await tool("restore-policy.mjs", restoreThen("CREATE POLICY ph3_copy_only ON app.job FOR SELECT TO jobguard_runtime USING (false)"));
      await assert.rejects(update([...release, probe()], { tools: { pgRestore: extra } }), /does not have the live database's structure \(policy:app\.job\.ph3_copy_only\)/u);
      // Q7: a copy whose rule means something else is refused even when only its brackets differ.
      await client.query("CREATE POLICY ph3_grouped ON app.job AS RESTRICTIVE FOR SELECT TO jobguard_runtime USING ((practice_scenario = 'home' OR title = 'x') AND id IS NULL)");
      try {
        const regroup = await tool("restore-regroup.mjs", restoreThen(`DROP POLICY ph3_grouped ON app.job;
          CREATE POLICY ph3_grouped ON app.job AS RESTRICTIVE FOR SELECT TO jobguard_runtime USING (practice_scenario = 'home' OR (title = 'x' AND id IS NULL))`));
        await assert.rejects(update([...release, probe()], { tools: { pgRestore: regroup } }), /does not have the live database's structure \(policy:app\.job\.ph3_grouped\)/u);
      } finally { await client.query("DROP POLICY ph3_grouped ON app.job"); }
      // A13.8: a dump that never ends is stopped at its limit.
      const hang = await tool("dump-hang.mjs", "await new Promise(resolve => setTimeout(resolve, 60_000));");
      const started = Date.now();
      await assert.rejects(update([...release, probe()], { tools: { pgDump: hang }, toolLimits: { dumpMs: 1_500, restoreMs: 60_000 } }), /dump-hang\.mjs did not finish within 2 s and was stopped/u);
      assert.ok(Date.now() - started < 20_000);
      await untouched();
      assert.equal((await control.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'jobguard-pilot-update'")).rows[0].n, 0, "no tool session left");
    });

    await t.test("applies only the one new migration, in a transaction with its ledger row; firm rows unchanged", async () => {
      const applied = await update([...release, probe()]);
      assert.deepEqual(applied, ["v2:2999_ph3_update_probe.sql"]);
      assert.ok(await exists("app.ph3_update_probe"));
      assert.equal(await ledgerCount(), release.length + 1);
      assert.deepEqual(await firmRows(client), before);
      assert.equal(await deploymentMode(client), "pilot");
      assert.equal(await lastState(), "done");
      assert.equal((await control.query("SELECT 1 FROM pg_database WHERE datname = $1", [BACKUP_COPY])).rowCount, 0, "the checked copy is dropped");
      // Q8: the state row names the dump the updater itself wrote (mode 600, its own name) and what restoring it gives.
      const { rows: [row] } = await client.query(`SELECT backup_file, backup_sha256, recovery FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`);
      assert.match(row.backup_file, BACKUP_NAME);
      const file = join(dumpDir, row.backup_file);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal(createHash("sha256").update(await readFile(file)).digest("hex"), row.backup_sha256);
      assert.match(row.recovery.content, /^[0-9a-f]{64}$/u);
      assert.ok(row.recovery.objects["policy:app.job.v2_practice_firm"], "the restored copy's policies are recorded");
      assert.ok(row.recovery.cluster["role:jobguard_runtime"], "the server's roles are recorded");
      assert.equal(row.recovery.database.owner, "postgres");
    });

    await t.test("a second run applies nothing and changes nothing", async () => {
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      assert.deepEqual(await update([...release, probe()]), []);
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("Q1: a pilot bootstrapped before the update state gets it from the update, keeping ledger, marker and data", async () => {
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      await client.query(`DROP FUNCTION public.jobguard_v2_pilot_update_blocked(); DROP TABLE ${UPDATE_STATE}`);
      assert.match(await runtimeHold(), /no update state yet \(deploy\/pilot\/update\.sh adds it/u, "the start gate holds the apps meanwhile");
      assert.deepEqual(await update([...release, probe()]), []);
      assert.equal(await runtimeHold(), null, "the gate opens once the update has added the state");
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
      assert.equal(await deploymentMode(client), "pilot");
      for (const role of ["jobguard_runtime", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,$2,'SELECT') AS allowed", [role, UPDATE_STATE])).rows[0].allowed, false);
      }
    });

    await t.test("BA29: the first update on a pilot without update state fails; the recovery puts it back and opens it", async () => {
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      await client.query(`DROP FUNCTION public.jobguard_v2_pilot_update_blocked(); DROP TABLE ${UPDATE_STATE}`);
      const bad = migration("2996_ph3_first_fail.sql", "BEGIN;\nCREATE TABLE app.ph3_first_fail (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...release, probe(), bad]), /division by zero.*marked failed/su);
      assert.equal(await lastState(), "failed");
      // Its dump was taken before the update added its state: the recovery adds it to the restored copy, and the
      // checks under the live name expect exactly that.
      const done = await recover();
      assert.equal(done.resumed, false);
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeHold(), null, "the runtime login connects to the recovered database and the gate is open");
      assert.equal(await exists("app.ph3_first_fail"), false);
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
      for (const role of ["jobguard_runtime", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,$2,'SELECT') AS allowed", [role, UPDATE_STATE])).rows[0].allowed, false);
      }
      // What main hands deploy/pilot/recover.sh (tools/v2-pilot-recover-host.test.mjs runs the script on both).
      const outcomes = await mkdtemp(join(root, "outcome-"));
      recordOutcome(outcomes, done);
      assert.equal(await readFile(join(outcomes, RECOVER_OUTCOME), "utf8"), "restored\n");
      recordOutcome(outcomes, { update: 1, unfrozen: true });
      assert.equal(await readFile(join(outcomes, RECOVER_OUTCOME), "utf8"), "unfrozen\n");
      assert.equal((await stat(join(outcomes, RECOVER_OUTCOME))).mode & 0o777, 0o600);
      await control.query(`DROP DATABASE ${done.failed}`);
      assert.deepEqual(await update([...release, probe()]), [], "the next update runs");
    });

    await t.test("refuses a changed (drifted) migration, an unknown one and an out-of-order one, applying nothing", async () => {
      const ledger = await ledgerCount();
      const runs = (await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n;
      const extra = migration("2998_ph3_late_insert.sql", "CREATE TABLE app.ph3_must_not_exist (id int);");
      await assert.rejects(update([...release, probe("BEGIN;\nCREATE TABLE app.ph3_update_probe (id bigint PRIMARY KEY);\nCOMMIT;\n")]), /drift/u);
      await assert.rejects(update(release), /unknown migration/u);
      await assert.rejects(update([...release, extra, probe()]), /out of order/u);
      await client.query(`UPDATE ${LEDGER} SET sha256=$1 WHERE kind='v2' AND name='2002_v2_work_plan.sql'`, ["e".repeat(64)]);
      await assert.rejects(update([...release, probe(), extra]), /2002_v2_work_plan.sql changed since it was applied \(drift\)/u);
      await client.query(`UPDATE ${LEDGER} SET sha256=$1 WHERE kind='v2' AND name='2002_v2_work_plan.sql'`,
        [release.find(e => e.kind === "v2" && e.name === "2002_v2_work_plan.sql").sha256]);
      // A13.4: a transaction shape that could commit work without its ledger row is refused before anything runs.
      const split = migration("2998_ph3_split.sql", "CREATE TABLE app.ph3_must_not_exist (id int);\nCOMMIT;\nSELECT 1;\n");
      await assert.rejects(update([...release, probe(), split]), /controls its own transaction/u);
      // Q7 P2: the carriage-return case on real PostgreSQL: refused with the database, ledger and security unchanged.
      const security = await securitySnapshot(client);
      const hidden = migration("2998_ph3_cr.sql", "BEGIN;\nCREATE TABLE app.ph3_cr_committed (id int);\n-- note\rCOMMIT;\nCREATE TABLE app.ph3_must_not_exist (id int);\nCOMMIT;\n");
      await assert.rejects(update([...release, probe(), hidden]), /controls its own transaction/u);
      assert.equal(await exists("app.ph3_cr_committed"), false);
      assert.equal(await ledgerCount(), ledger, "Q8 P2: no ledger row for the refused file");
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${LEDGER} WHERE name = '2998_ph3_cr.sql'`)).rows[0].n, 0);
      assert.deepEqual(securityChanges(security, await securitySnapshot(client)), [], "no security object changed");
      // A13.2: a reviewed entry for other bytes is refused before anything runs.
      await assert.rejects(update([...release, probe(), extra], { allowlist: { [extra.name]: { sha256: "0".repeat(64), objects: {} } } }),
        /reviewed security changes for 2998_ph3_late_insert\.sql were for different file contents/u);
      assert.equal(await exists("app.ph3_must_not_exist"), false);
      assert.equal(await ledgerCount(), ledger);
      assert.deepEqual(await firmRows(client), before);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n, runs, "no update recorded");
    });

    await t.test("refuses a new shared-schema migration that would replace a V2-patched routine, before any change", async () => {
      const shared = { kind: "common", name: "0999_ph3_shared_replace.sql",
        sql: "BEGIN;\nCREATE OR REPLACE FUNCTION app.lp6_session_authority(text,text,uuid) RETURNS SETOF record LANGUAGE sql AS 'SELECT NULL::record';\nCOMMIT;\n" };
      shared.sha256 = sha256(shared.sql);
      const guard = async () => (await client.query("SELECT pg_get_functiondef('app.lp6_session_authority(text,text,uuid)'::regprocedure) AS d")).rows[0].d;
      const pilotCheck = await guard();
      assert.match(pilotCheck, /v2_pilot_linked_credential_allowed/u, "2343's pilot sign-in check is in place");
      const common = release.filter(e => e.kind === "common");
      await assert.rejects(update([...common, shared, ...release.filter(e => e.kind === "v2"), probe()]),
        /0999_ph3_shared_replace\.sql \(redefines function:app\.lp6_session_authority, which V2 migrations patch\)/u);
      assert.equal(await guard(), pilotCheck);
    });

    await t.test("A13.4: a migration that fails part-way leaves nothing and holds updates and apps until the restore", async () => {
      const half = migration("2996_ph3_half.sql", "BEGIN;\nCREATE TABLE app.ph3_half (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...release, probe(), half], { allowlist: { [probe().name]: reviews[probe().name] } }), /division by zero.*marked failed.*run the recovery \(deploy\/pilot\/recover\.sh/su);
      assert.equal(await exists("app.ph3_half"), false);
      assert.equal(await ledgerCount(), release.length + 1, "no ledger row without its migration");
      assert.equal(await lastState(), "failed");
      assert.match(await runtimeHold(), /is failed since .*division by zero/u, "the start gate holds the apps");
      // Retrying, even with the file fixed, is refused until the pre-update backup is restored.
      await assert.rejects(update([...release, probe(), fixed]), /an earlier update \d+ is failed/u);
      await restore();
      assert.equal(await lastState(), "recovered", "the recovery put back the database from before the failed run, and recorded it");
      assert.equal(await runtimeHold(), null);
      assert.deepEqual(await update([...release, probe(), fixed]), ["v2:2996_ph3_half.sql"]);
      assert.deepEqual(await firmRows(client), before);
    });
    const applied = [...release, probe(), fixed];

    await t.test("Q1 A13.16: when the first of two new migrations commits and the second fails, the restore takes both back", async () => {
      const first = migration("2997_ph3_two_a.sql", "BEGIN;\nCREATE TABLE app.ph3_two_a (id int);\nCOMMIT;\n");
      const second = migration("2998_ph3_two_b.sql", "BEGIN;\nCREATE TABLE app.ph3_two_b (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      await review(first);
      await assert.rejects(update([...applied, first, second]), /2998|division by zero.*marked failed/su);
      assert.equal(await exists("app.ph3_two_a"), true, "the first file committed on its own");
      assert.equal(await exists("app.ph3_two_b"), false);
      assert.equal(await lastState(), "failed");
      assert.match(await runtimeHold(), /is failed/u);
      await restore();
      assert.equal(await exists("app.ph3_two_a"), false, "the pre-update backup takes the committed file back too");
      assert.equal(await ledgerCount(), release.length + 2);
      assert.equal(await runtimeHold(), null);
    });

    await t.test("Q8 A13.5/A13.6: the recovery takes only the failed update's own dump, refuses changed roles or a restore that differs, and keeps the failed database", async () => {
      const first = migration("2997_ph3_rec_a.sql", "BEGIN;\nCREATE TABLE app.ph3_rec_a (id int);\nCOMMIT;\n");
      const second = migration("2998_ph3_rec_b.sql", "BEGIN;\nSELECT 1 / 0;\nCOMMIT;\n");
      await review(first);
      await assert.rejects(update([...applied, first, second]), /division by zero.*marked failed/su);
      assert.equal(await exists("app.ph3_rec_a"), true, "the first file committed");
      const failedDir = dumpDir;
      const { rows: [row] } = await client.query(`SELECT id, backup_file FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`);
      const file = join(failedDir, row.backup_file);
      const still = async () => {
        assert.equal(await exists("app.ph3_rec_a"), true, "nothing was swapped");
        assert.equal(await lastState(), "failed");
        assert.equal((await control.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'jobguard\\_v2\\_failed\\_%'")).rows[0].n, 0);
      };
      // While anything is connected to the live database (the apps), nothing is swapped.
      await assert.rejects(recoverPilot(control, { backupDir: failedDir, databaseUrl: liveUrl, openDatabase }), /session\(s\) are still connected to jobguard_v2_local/u);
      await still();
      // No file can be chosen: another dump put in its place (here one of the database as the failed run left it, as
      // an older backup would be) is refused, and so is a missing one.
      const real = await readFile(file);
      execFileSync("pg_dump", ["--format=custom", `--file=${file}`, `--dbname=${liveUrl}`], { stdio: "pipe" });
      await assert.rejects(recover(), new RegExp(`${row.backup_file.replaceAll(".", "\\.")} is not the file update ${row.id} took`, "u"));
      await writeFile(file, real);
      await rename(file, `${file}.away`);
      await assert.rejects(recover(), /is not in/u);
      await rename(`${file}.away`, file);
      await still();
      // The server's roles must be what they were: a restore can't bring them back.
      await control.query("ALTER ROLE jobguard_v2_shadow CONNECTION LIMIT 9");
      try { await assert.rejects(recover(), /roles or memberships changed since update \d+ took its dump.*role:jobguard_v2_shadow/su); }
      finally { await control.query("ALTER ROLE jobguard_v2_shadow CONNECTION LIMIT -1"); }
      // A restore that doesn't give exactly the recorded database is refused: a firm policy lost, or rows that differ.
      const lost = await tool("restore-drop-policy.mjs", restoreThen("DROP POLICY v2_practice_firm ON app.job"));
      await assert.rejects(recover({ tools: { pgRestore: lost } }), /security objects are not the ones update \d+ recorded: policy:app\.job\.v2_practice_firm/u);
      const added = await tool("restore-add-row.mjs", restoreThen("INSERT INTO control_plane.tenant(id) VALUES ('55555555-5555-4555-8555-555555555555')"));
      await assert.rejects(recover({ tools: { pgRestore: added } }), /does not hold the rows update \d+ recorded/u);
      await still();
      // The real recovery: the database from before the failed run is back under its name, gate open, failed one kept.
      const done = await recover();
      assert.equal(done.update, Number(row.id));
      assert.equal(await exists("app.ph3_rec_a"), false, "the committed first file is taken back");
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeHold(), null, "the runtime login connects to the recovered database and the gate is open");
      assert.deepEqual(await firmRows(client), before);
      assert.deepEqual((await client.query("SELECT datname FROM pg_database WHERE datname IN ($1, $2)", ["jobguard_v2_recovering", BACKUP_COPY])).rows, []);
      const kept = await openDatabase(done.failed);
      try { assert.equal((await kept.query("SELECT to_regclass('app.ph3_rec_a') IS NOT NULL AS present")).rows[0].present, true, "the failed database is kept as it was"); }
      finally { await kept.end(); }
      for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_v2_queue"]) {
        assert.equal((await control.query("SELECT has_database_privilege($1, $2, 'CONNECT') AS c", [role, done.failed])).rows[0].c, false, `${role} can't connect to the kept database`);
        assert.equal((await control.query("SELECT has_database_privilege($1, 'jobguard_v2_local', 'CONNECT') AS c", [role])).rows[0].c, true, `${role} connects to the recovered one`);
      }
      await control.query(`DROP DATABASE ${done.failed}`);
      await assert.rejects(recover(), /the latest update is "recovered": there is nothing to recover from/u);
      assert.deepEqual(await update(applied), [], "the next update runs");
    });

    await t.test("Q9 A13.6: the write freeze keeps every app login out from before the dump; a refusal before any change lifts it, a failed update keeps it", async () => {
      // A session the apps left open is ended, and while pg_dump runs the runtime login can't connect.
      const open = new Client({ host: "127.0.0.1", port: v2Port, user: "jobguard_runtime", password: targets.runtimePassword, database: "jobguard_v2_local" });
      await open.connect();
      open.on("error", () => undefined);
      const seen = join(root, "freeze-seen.txt");
      const watching = await tool("dump-watch-freeze.mjs", `let out = "connected";
try { execFileSync("psql", ["-tAc", "SELECT 1"], { env: { ...process.env, PGUSER: "jobguard_runtime", PGPASSWORD: ${JSON.stringify(targets.runtimePassword)} }, stdio: "pipe" }); }
catch (error) { out = String(error.stderr); }
writeFileSync(${JSON.stringify(seen)}, out);
execFileSync("pg_dump", args, { stdio: ["ignore", "inherit", "inherit"] });`);
      assert.deepEqual(await update(applied, { tools: { pgDump: watching } }), [], "nothing to apply");
      assert.match(await readFile(seen, "utf8"), /too many connections for database "jobguard_v2_local"/u, "no app login could connect while the dump was taken");
      await assert.rejects(open.query("SELECT 1"), "the session open before the update was ended");
      await open.end().catch(() => undefined);
      assert.equal(await runtimeConnects(), true, "lifted once the update had nothing to do");
      // A refusal before any change (here the dump doesn't restore) lifts it too.
      const broken = await tool("restore-fails.mjs", "process.exit(3);");
      await assert.rejects(update(applied, { tools: { pgRestore: broken } }), /does not restore whole/u);
      assert.equal(await runtimeConnects(), true, "lifted after a refusal that changed nothing");
      // Review Q11: another login the freeze can't keep out (superuser, or above row security) is refused before it.
      await control.query("CREATE ROLE ph3_other LOGIN BYPASSRLS PASSWORD 'ph3-other-test-only'");
      try {
        await assert.rejects(update(applied), /other logins can write past the write freeze \(ph3_other: superuser or above row security\)/u);
        assert.equal(await runtimeConnects(), true, "refused before freezing");
      } finally { await control.query("DROP ROLE ph3_other"); }
      // Review Q11: a state row that can't be written (here a trigger refuses it) means nothing holds: the freeze is
      // lifted and nothing is recorded.
      const states = async () => (await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n;
      const had = await states();
      const late = migration("2998_ph3_late.sql", "BEGIN;\nCREATE TABLE app.ph3_late (id int);\nCOMMIT;\n");
      await review(late);
      await client.query(`CREATE FUNCTION public.ph3_no_state() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ph3 state write refused'; END $$;
        CREATE TRIGGER ph3_no_state BEFORE INSERT ON ${UPDATE_STATE} FOR EACH ROW EXECUTE FUNCTION public.ph3_no_state()`);
      try {
        await assert.rejects(update([...applied, late]), /ph3 state write refused/u);
        assert.equal(await states(), had, "nothing recorded");
        assert.equal(await exists("app.ph3_late"), false, "nothing applied");
        assert.equal(await runtimeConnects(), true, "no hold, so the freeze is lifted");
      } finally { await client.query(`DROP TRIGGER ph3_no_state ON ${UPDATE_STATE}; DROP FUNCTION public.ph3_no_state()`); }
      // A failed update keeps it, with the hold, until the recovery has finished.
      const bad = migration("2998_ph3_freeze.sql", "BEGIN;\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...applied, bad]), /division by zero.*marked failed/su);
      assert.equal(await runtimeConnects(), false, "a failed update keeps every app login out");
      assert.match(await runtimeHold(), /^write freeze; update \d+ is failed/u);
      await restore();
      assert.equal(await runtimeConnects(), true, "the recovery lifts it at the end");
      assert.equal(await runtimeHold(), null);
      // Review Q11: a finished update or recovery that stopped before lifting the freeze: the recovery command lifts it
      // and changes nothing else.
      await control.query("ALTER DATABASE jobguard_v2_local CONNECTION LIMIT 0");
      const lifted = await recover();
      assert.equal(lifted.unfrozen, true);
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeConnects(), true);
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("Q12: a connection lost while the running row is written is read back on a new one and the freeze lifted; with no answer the recovery lifts it, also with no update recorded", async () => {
      const lost = migration("2998_ph3_lost.sql", "BEGIN;\nCREATE TABLE app.ph3_lost (id int);\nCOMMIT;\n");
      await review(lost);
      const states = async () => (await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n;
      const had = await states();
      // The state insert ends its own session part-way: the update's connection is lost and the insert never commits.
      await client.query(`CREATE FUNCTION public.ph3_lose() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5); RETURN NEW; END $$;
        CREATE TRIGGER ph3_lose BEFORE INSERT ON ${UPDATE_STATE} FOR EACH ROW EXECUTE FUNCTION public.ph3_lose()`);
      try {
        client.on("error", () => undefined);
        await assert.rejects(update([...applied, lost]));
        await replaceClient();
        assert.equal(await states(), had, "nothing recorded");
        assert.equal(await exists("app.ph3_lost"), false, "nothing applied");
        assert.equal(await runtimeConnects(), true, "read back on a new connection: no row, so the freeze was lifted over it");
        assert.equal(await watchSlots(), 0, "and the write watch dropped");
        // No second connection either (the server went away): it can't tell, so the freeze stays, and says so.
        client.on("error", () => undefined);
        await assert.rejects(update([...applied, lost], { openLive: () => { throw new Error("ph3: no second connection"); } }),
          /could not be ruled out, so the write freeze stays: run deploy\/pilot\/recover\.sh/u);
        await replaceClient();
        assert.equal(await runtimeConnects(), false, "kept out");
        assert.equal(await states(), had);
        const unfrozen = await recover();
        assert.equal(unfrozen.unfrozen, true, "the recovery only lifts the freeze (the latest update finished)");
        assert.equal(await runtimeConnects(), true);
        assert.equal(await watchSlots(), 0);
        // The same on a pilot whose first update this is (no update recorded at all).
        await client.query(`CREATE TABLE public.ph3_saved_state AS SELECT * FROM ${UPDATE_STATE}; DELETE FROM ${UPDATE_STATE}`);
        try {
          client.on("error", () => undefined);
          await assert.rejects(update([...applied, lost], { openLive: () => { throw new Error("ph3: no second connection"); } }), /write freeze stays/u);
          await replaceClient();
          assert.equal(await runtimeConnects(), false);
          const first = await recover();
          assert.deepEqual([first.unfrozen, first.update], [true, null], "no update recorded: only the freeze is lifted");
          assert.equal(await runtimeConnects(), true);
          assert.equal(await exists("app.ph3_lost"), false);
        } finally {
          await client.query("SELECT 1").catch(replaceClient);
          await client.query(`DROP TRIGGER ph3_lose ON ${UPDATE_STATE}`); // before the rows go back, or it ends this session too
          await client.query(`INSERT INTO ${UPDATE_STATE} OVERRIDING SYSTEM VALUE SELECT * FROM public.ph3_saved_state; DROP TABLE public.ph3_saved_state`);
        }
      } finally {
        await client.query("SELECT 1").catch(replaceClient);
        await client.query(`DROP TRIGGER IF EXISTS ph3_lose ON ${UPDATE_STATE}; DROP FUNCTION IF EXISTS public.ph3_lose()`);
      }
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("Q12 A13.6: work the updater's own login commits after the dump is caught by the write watch; the recovery refuses until a person accepts that exact list", async () => {
      await client.query("CREATE TABLE public.ph3_watch_note (id int PRIMARY KEY, note text)");
      assert.deepEqual(await update(applied), [], "nothing to apply");
      assert.equal(await watchSlots(), 0, "a finished update drops its watch");
      // Another session using the same superuser login as the update (the freeze can't keep it out) commits a row
      // after the dump and leaves; then the update fails.
      const asSuperuser = sql => execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-qd", liveUrl, "-c", sql], { stdio: "pipe" });
      const bad = migration("2998_ph3_watch.sql", "BEGIN;\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...applied, bad], { onBackup: () => asSuperuser("INSERT INTO public.ph3_watch_note VALUES (1, 'typed after the dump')") }),
        /division by zero.*marked failed/su);
      assert.equal(await watchSlots(), 1, "a failed update keeps its watch for the recovery");
      const refused = await recover().then(() => null, error => error);
      assert.match(refused?.message ?? "", /1 transaction\(s\) another session committed after update \d+'s dump would be lost \(written to later-writes-update-\d+-[0-9a-f]{12}\.txt in the backup folder\).*--accept-later-writes [0-9a-f]{64}.*swapped back, nothing was changed/su);
      const first = refused.message.match(/--accept-later-writes ([0-9a-f]{64})/u)[1];
      assert.equal(await lastState(), "failed", "the failed database has its name back");
      assert.deepEqual((await client.query("SELECT id, note FROM public.ph3_watch_note")).rows, [{ id: 1, note: "typed after the dump" }], "the later work is still there");
      assert.equal(await runtimeConnects(), false, "still frozen");
      const saved = await readFile(join(dumpDir, refused.message.match(/later-writes-update-\d+-[0-9a-f]{12}\.txt/u)[0]), "utf8");
      assert.match(saved, /table public\.ph3_watch_note: INSERT: id\[integer\]:1 note\[text\]:'typed after the dump'/u, "the file shows the work");
      assert.doesNotMatch(saved, new RegExp(`${UPDATE_STATE.split(".").at(-1)}|jobguard_v2_pilot_migration`, "u"), "the update's own work (its state row, its ledger) is not in it");
      // More work after the refusal: the accepted list no longer matches, so it refuses again with the new one.
      asSuperuser("UPDATE public.ph3_watch_note SET note = 'and changed after the refusal'");
      const again = await recover({ acceptLaterWrites: first }).then(() => null, error => error);
      assert.match(again?.message ?? "", /2 transaction\(s\)/u);
      const second = again.message.match(/--accept-later-writes ([0-9a-f]{64})/u)[1];
      assert.notEqual(second, first);
      // Review Q13: a list cut off at its limit (here 3 changes: the first transaction only) is never accepted, even
      // with the sha of the whole list: work nobody saw could be beyond it.
      const cut = await recover({ acceptLaterWrites: second, laterWritesLimit: 3 }).then(() => null, error => error);
      assert.match(cut?.message ?? "", /more than 1 transaction\(s\).*This can't be accepted \(the list is cut off, so it may not show all of it\).*swapped back/su);
      assert.doesNotMatch(cut.message, /--accept-later-writes/u, "no sha to accept");
      assert.equal(await lastState(), "failed");
      // Accepted, it recovers: the database is as the dump had it, without that work, and the watch is gone.
      const done = await recover({ acceptLaterWrites: second });
      assert.equal(await lastState(), "recovered");
      assert.deepEqual((await client.query("SELECT count(*)::int AS n FROM public.ph3_watch_note")).rows[0].n, 0, "accepted as lost");
      assert.equal(await watchSlots(), 0);
      assert.equal(await runtimeHold(), null);
      await control.query(`DROP DATABASE ${done.failed}`);
      // Review Q13: a watch that is gone, replaced or read past can't rule anything out, and can't be accepted.
      const unacceptable = async pattern => {
        const refusal = await recover().then(() => null, error => error);
        assert.match(refusal?.message ?? "", new RegExp(`${pattern}.*This can't be accepted \\(nothing after the dump can be ruled out\\).*swapped back`, "su"));
        assert.doesNotMatch(refusal.message, /--accept-later-writes/u);
        assert.equal(await lastState(), "failed");
        assert.equal(await runtimeConnects(), false, "still frozen");
      };
      // Test-only stand-in for the reviewed procedure a person would follow: point the failed update's record at the
      // watch as it now is (never something the tooling does), marked like the update's own work so the watch leaves
      // this fix-up itself out.
      const pointRecordAtWatch = async () => {
        await client.query("SELECT pg_replication_origin_session_setup('jobguard_pilot_update')");
        try {
          await client.query(`UPDATE ${UPDATE_STATE} SET recovery = jsonb_set(recovery, '{watch,from}',
            to_jsonb((SELECT confirmed_flush_lsn::text FROM pg_replication_slots WHERE slot_name = 'jobguard_pilot_write_watch')))
            WHERE id = (SELECT max(id) FROM ${UPDATE_STATE})`);
        } finally { await client.query("SELECT pg_replication_origin_session_reset()"); }
      };
      await assert.rejects(update([...applied, bad]), /division by zero/u);
      await control.query("SELECT pg_drop_replication_slot('jobguard_pilot_write_watch')");
      await unacceptable("there is no write watch on this database");
      // Replaced: work committed, then a new, empty watch made under the same name.
      asSuperuser("INSERT INTO public.ph3_watch_note VALUES (2, 'hidden by a new watch')");
      await client.query("SELECT pg_create_logical_replication_slot('jobguard_pilot_write_watch', 'test_decoding')");
      await unacceptable("the write watch does not run unbroken from the update's dump \\(it was recorded at [0-9A-F/]+, it now reads from [0-9A-F/]+");
      // Read past: the watch is the update's own, but its changes were taken, so it now looks empty.
      await pointRecordAtWatch();
      asSuperuser("INSERT INTO public.ph3_watch_note VALUES (3, 'taken from the watch')");
      await client.query("SELECT count(*) FROM pg_logical_slot_get_changes('jobguard_pilot_write_watch', NULL, NULL)");
      await unacceptable("the write watch does not run unbroken from the update's dump");
      await pointRecordAtWatch();
      const settled = await recover();
      await control.query(`DROP DATABASE ${settled.failed}`);
      await client.query("DROP TABLE public.ph3_watch_note");
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("Q9: the recovery never drops a database it didn't make, holds the restored one until its checks pass under the live name, swaps back on a failed check and finishes after a stop", async () => {
      const bad = migration("2998_ph3_hold.sql", "BEGIN;\nCREATE TABLE app.ph3_hold (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      // Reserved names: a database already called jobguard_v2_update_check or jobguard_v2_recovering that this
      // tooling didn't make is refused, never dropped (the round 4 restore dropped it WITH (FORCE)).
      await control.query(`CREATE DATABASE ${BACKUP_COPY}`);
      try {
        await assert.rejects(update(applied), new RegExp(`a database named ${BACKUP_COPY} already exists and is not a copy this tooling made`, "u"));
        assert.equal((await control.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [BACKUP_COPY])).rows[0].n, 1, "kept");
        assert.equal(await runtimeConnects(), true, "the refusal lifted the freeze");
      } finally { await control.query(`DROP DATABASE ${BACKUP_COPY}`); }
      await assert.rejects(update([...applied, bad]), /division by zero.*marked failed/su);
      await control.query("CREATE DATABASE jobguard_v2_recovering");
      try {
        await assert.rejects(recover(), /a database named jobguard_v2_recovering already exists and is not a copy this tooling made/u);
        assert.equal((await control.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = 'jobguard_v2_recovering'")).rows[0].n, 1, "kept");
      } finally { await control.query("DROP DATABASE jobguard_v2_recovering"); }
      assert.equal(await lastState(), "failed");
      // A check that fails under the live name swaps the names back; the restored database is held all the while.
      await assert.rejects(recover({ onSwapped: async () => {
        const placed = await openDatabase("jobguard_v2_local");
        try {
          assert.match((await placed.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked, /is recovering since/u, "held before its checks");
          assert.equal(await runtimeConnects(), false, "and closed to app logins");
          await placed.query("DROP POLICY v2_practice_firm ON app.job");
        } finally { await placed.end(); }
      } }), /fails its checks under the live name: its security objects are not the ones update \d+ recorded: policy:app\.job\.v2_practice_firm.*swapped back/su);
      assert.equal(await lastState(), "failed", "the failed database has its name back");
      assert.equal(await exists("app.ph3_hold"), false, "the migration rolled back; nothing else changed");
      assert.equal(await runtimeConnects(), false, "still frozen");
      // Stopped after the swap: the restored database holds the apps ("recovering") and the next run finishes it.
      await assert.rejects(recover({ onSwapped: () => { throw new Error("stopped here"); } }), /stopped here/u);
      assert.match((await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked, /is recovering since/u);
      assert.equal(await runtimeConnects(), false, "nothing app-side can reach it meanwhile");
      // Review BA29: a server-wide change made while it was stopped is caught when it resumes (a restore can't undo it).
      await control.query("GRANT pg_read_all_data TO jobguard_runtime");
      try {
        await assert.rejects(recover(), /fails its checks under the live name: the server's roles or memberships changed since update \d+ took its dump.*member:pg_read_all_data>jobguard_runtime.*swapped back/su);
      } finally { await control.query("REVOKE pg_read_all_data FROM jobguard_runtime"); }
      assert.equal(await lastState(), "failed", "the failed database has its name back");
      assert.equal(await runtimeConnects(), false, "still frozen");
      await assert.rejects(recover({ onSwapped: () => { throw new Error("stopped again"); } }), /stopped again/u);
      assert.match((await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked, /is recovering since/u);
      const done = await recover();
      assert.equal(done.resumed, true);
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeHold(), null, "gate and freeze open only now");
      assert.deepEqual(await firmRows(client), before);
      await control.query(`DROP DATABASE ${done.failed}`);
      await control.query("DROP DATABASE IF EXISTS jobguard_v2_recovering");
    });

    await t.test("BA29 (Claude round 9, A): a recovery resumed after its write watch was read that fails a check stays in place, held, and finishes once the cause is gone", async () => {
      const bad = migration("2998_ph3_noted.sql", "BEGIN;\nCREATE TABLE app.ph3_noted (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...applied, bad]), /division by zero.*marked failed/su);
      // Stopped after the watch's result was noted and the slot dropped, before "recovered".
      await assert.rejects(recover({ onNoted: () => { throw new Error("stopped after the watch was noted"); } }), /stopped after the watch was noted/u);
      assert.equal(await watchSlots(), 0, "the write watch is gone");
      const held = async () => (await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`)).rows[0].blocked;
      assert.match(await held(), /is recovering since/u);
      // A check that fails on the resume no longer swaps the failed database back (its watch can't be read again).
      await control.query("GRANT pg_read_all_data TO jobguard_runtime");
      try {
        await assert.rejects(recover(), /roles or memberships changed.*it stays in place, held.*write watch has already been read and dropped/su);
      } finally { await control.query("REVOKE pg_read_all_data FROM jobguard_runtime"); }
      assert.match(await held(), /is recovering since/u, "the restored database keeps the live name, held");
      assert.equal(await exists("app.ph3_noted"), false);
      assert.equal(await runtimeConnects(), false, "still frozen");
      // Once the cause is gone, the next run finishes it.
      const done = await recover();
      assert.equal(done.resumed, true);
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeHold(), null);
      assert.deepEqual(await firmRows(client), before);
      await control.query(`DROP DATABASE ${done.failed}`);
      await control.query("DROP DATABASE IF EXISTS jobguard_v2_recovering");
    });

    await t.test("Q1: a role, membership or per-role setting change is refused even when reviewed (a restore can't undo it)", async () => {
      const cluster = migration("2997_ph3_cluster.sql", `BEGIN;
ALTER ROLE jobguard_v2_shadow CONNECTION LIMIT 5;
GRANT pg_read_all_data TO jobguard_runtime;
ALTER ROLE jobguard_runtime SET search_path = public;
COMMIT;
`);
      await review(cluster);
      const error = await update([...applied, cluster]).then(() => null, caught => caught);
      assert.ok(error, "refused although reviewed");
      for (const key of ["role:jobguard_v2_shadow", "member:pg_read_all_data>jobguard_runtime", "role-setting:jobguard_runtime:*"]) {
        assert.ok(error.message.includes(key), `${key} in: ${error.message}`);
      }
      assert.match(error.message, /never allowed here/u);
      assert.equal((await client.query("SELECT rolconnlimit FROM pg_roles WHERE rolname = 'jobguard_v2_shadow'")).rows[0].rolconnlimit, -1, "rolled back");
      assert.equal((await client.query("SELECT pg_has_role('jobguard_runtime', 'pg_read_all_data', 'MEMBER') AS m")).rows[0].m, false);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_db_role_setting WHERE setrole = 'jobguard_runtime'::regrole")).rows[0].n, 0);
      await restore();
    });

    await t.test("Q7: a second grant of a membership by another grantor is its own security object", async () => {
      await client.query("BEGIN");
      try {
        const { rows: [m] } = await client.query(`SELECT m.roleid::regrole::text AS role, m.member::regrole::text AS member, m.grantor::regrole::text AS grantor,
            m.inherit_option, m.set_option FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
          WHERE r.rolname NOT LIKE 'pg\\_%' AND NOT m.admin_option ORDER BY 1, 2 LIMIT 1`);
        assert.ok(m, "the pilot has a membership to copy");
        await client.query("CREATE ROLE ph3_other_grantor");
        await client.query(`GRANT ${m.role} TO ph3_other_grantor WITH ADMIN OPTION`);
        const before = await securitySnapshot(client);
        // Same options as the existing grant: under a key without the grantor the two rows were one, and this was hidden.
        await client.query(`GRANT ${m.role} TO ${m.member} WITH INHERIT ${m.inherit_option}, SET ${m.set_option} GRANTED BY ph3_other_grantor`);
        const changes = securityChanges(before, await securitySnapshot(client)).map(({ key }) => key);
        assert.ok(changes.includes(`member:${m.role}>${m.member} by ph3_other_grantor`), changes.join(", "));
        assert.ok(unreviewedChanges(securityChanges(before, await securitySnapshot(client)), {}).length > 0, "and it is refused");
      } finally { await client.query("ROLLBACK"); }
    });

    await t.test("Q1 A13.12/A13.16: an updater killed mid-run holds everything, and its CREATE grant is still taken back", async () => {
      // What a killed updater leaves: a 'running' row and the queue login's temporary CREATE. (This row names no dump,
      // as one written by hand would not: the recovery refuses it; the real killed run is the last test here.)
      const { rows: [fake] } = await client.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, state) VALUES ($1, $1, 'running') RETURNING id`, ["a".repeat(64)]);
      await client.query("GRANT CREATE ON DATABASE jobguard_v2_local TO jobguard_v2_queue");
      assert.match(await runtimeHold(), /is running since/u);
      await assert.rejects(update(applied), /an earlier update \d+ is running/u);
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false,
        "revoked although the update was refused");
      await assert.rejects(recover(), /update \d+ recorded no pre-update dump to recover from/u);
      await client.query(`DELETE FROM ${UPDATE_STATE} WHERE id = $1`, [fake.id]);
      assert.equal(await runtimeHold(), null);
      assert.deepEqual(await update(applied), []);
    });

    await t.test("A13.1/A13.2: a routine change nobody reviewed is rolled back, even when a comment names it, and holds", async () => {
      // Built by concatenation, and announced in a comment: neither counts as review.
      const sneaky = migration("2997_ph3_sneaky.sql", `-- deliberately changes app.v2_is_pilot()
BEGIN;
DO $x$ BEGIN EXECUTE 'ALTER FUNCTION app.' || 'v2_is' || '_pilot() SET search_path = pg_catalog, public'; END $x$;
COMMIT;
`);
      const routine = async () => (await client.query("SELECT proconfig::text AS c FROM pg_proc WHERE oid = 'app.v2_is_pilot()'::regprocedure")).rows[0].c;
      const was = await routine();
      await assert.rejects(update([...applied, sneaky]),
        /2997_ph3_sneaky\.sql changes security objects nobody reviewed for it \(.*?\): function:app\.v2_is_pilot\(\) -> [0-9a-f]{32} \(rolled back/u);
      assert.equal(await routine(), was, "rolled back");
      assert.equal(await ledgerCount(), release.length + 2);
      assert.equal(await lastState(), "failed");
      // The next run can't turn that failure into a successful no-op.
      await assert.rejects(update(applied), /an earlier update \d+ is failed/u);
      await restore();
    });

    const reviewed = migration("2997_ph3_reviewed.sql", "BEGIN;\nGRANT SELECT ON app.ph3_update_probe TO jobguard_migration;\nCOMMIT;\n");
    await t.test("A13.3: a new permissive policy, a PUBLIC grant and a role membership are each caught; a reviewed change passes", async () => {
      const opening = migration("2997_ph3_opening.sql", `BEGIN;
CREATE POLICY ph3_everyone ON app.job AS PERMISSIVE FOR SELECT TO jobguard_runtime USING (true);
GRANT SELECT ON app.ph3_update_probe TO PUBLIC;
GRANT jobguard_migration TO jobguard_v2_shadow;
COMMIT;
`);
      const error = await update([...applied, opening]).then(() => null, caught => caught);
      assert.ok(error, "refused");
      for (const key of ["policy:app.job.ph3_everyone", "relation:app.ph3_update_probe", "member:jobguard_migration>jobguard_v2_shadow"]) {
        assert.ok(error.message.includes(key), `${key} in: ${error.message}`);
      }
      assert.equal((await client.query("SELECT 1 FROM pg_policy WHERE polname = 'ph3_everyone'")).rowCount, 0, "rolled back");
      assert.equal((await client.query("SELECT pg_has_role('jobguard_v2_shadow', 'jobguard_migration', 'MEMBER') AS m")).rows[0].m, false);
      await restore();

      // Review is not enough on its own: a reviewed change that drops a firm's row security is still refused.
      const unforced = migration("2997_ph3_unforced.sql", "BEGIN;\nALTER TABLE app.job NO FORCE ROW LEVEL SECURITY;\nCOMMIT;\n");
      await review(unforced);
      await assert.rejects(update([...applied, unforced]),
        /2997_ph3_unforced\.sql breaks firm separation: app\.job: tenant table an app login can use without forced row security \(rolled back\)/u);
      assert.equal((await client.query("SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'app.job'::regclass")).rows[0].f, true);
      await restore();

      // The same kind of change, reviewed with its exact result, goes through.
      await client.query("BEGIN");
      const was = await securitySnapshot(client);
      await client.query("GRANT SELECT ON app.ph3_update_probe TO jobguard_migration");
      const expected = Object.fromEntries(securityChanges(was, await securitySnapshot(client)).map(({ key, hash }) => [key, hash]));
      await client.query("ROLLBACK");
      assert.deepEqual(Object.keys(expected), ["relation:app.ph3_update_probe"]);
      assert.deepEqual(await update([...applied, reviewed], { allowlist: { ...reviews, [reviewed.name]: { sha256: reviewed.sha256, objects: expected } } }), ["v2:2997_ph3_reviewed.sql"]);
      assert.equal(await lastState(), "done");
    });
    const all = [...applied, reviewed];

    await t.test("A13.8/A13.12: the lock wait is bounded, and a CREATE grant left by an interrupted update is taken back", async () => {
      const other = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
      try {
        await other.query("SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))");
        const started = Date.now();
        await assert.rejects(update(all, { limits: { ...LIMITS, lockWaitMs: 500 } }), /another bootstrap or update holds the database lock/u);
        assert.ok(Date.now() - started < 10_000);
        await other.query("SELECT pg_advisory_unlock(hashtext('jobguard_v2_local_bootstrap'))");
      } finally { await endPools(other); }
      // Q1 A13.8: a table lock held elsewhere stops the backup check (live side, then the copy's side) within the
      // limit, before anything is recorded or changed. The copy is made by the updater itself, so its lock is taken
      // right after the restore, by a stand-in pg_restore that leaves a session holding it.
      const short = { ...LIMITS, lockTimeout: "1s" };
      const states = async () => (await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n;
      const had = await states();
      // Review Q11: a session already open when the update starts, an admin one included, is ended by the write freeze,
      // so its lock goes with it and the update carries on.
      const blocker = new Client({ ...connection, database: "jobguard_v2_local" });
      blocker.on("error", () => undefined);
      await blocker.connect();
      try {
        await blocker.query("BEGIN; LOCK TABLE control_plane.tenant IN ACCESS EXCLUSIVE MODE");
        assert.deepEqual(await update(all, { limits: short }), [], "the freeze ended the session holding the lock");
        await assert.rejects(blocker.query("SELECT 1"), "the admin session open before the update was ended");
      } finally { await blocker.end().catch(() => undefined); }
      // A lock taken after the freeze (only a superuser can still connect) stops the dump within the limit: pg_dump's
      // --lock-wait-timeout ends its LOCK TABLE with a statement time limit. Live side: a stand-in pg_dump that first
      // leaves a session holding the lock.
      const lockingDump = await tool("lock-then-dump.mjs", `const { spawn } = await import("node:child_process");
const live = process.env.PGDATABASE;
const held = spawn("psql", ["-qd", live, "-c", "BEGIN; LOCK TABLE control_plane.tenant IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(30);"], { detached: true, stdio: "ignore" });
held.unref();
for (let i = 0; i < 100; i += 1) {
  const granted = execFileSync("psql", ["-tAqd", live, "-c", "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'tenant' AND l.mode = 'AccessExclusiveLock' AND l.granted"]).toString().trim();
  if (granted !== "0") break;
  await new Promise(resolve => setTimeout(resolve, 100));
}
try { execFileSync("pg_dump", args, { stdio: ["ignore", "inherit", "inherit"] }); } finally { process.kill(-held.pid); }`);
      {
        const started = Date.now();
        await assert.rejects(update(all, { limits: short, tools: { pgDump: lockingDump } }), /lock-then-dump.mjs failed .*pg_dump: error: .*canceling statement due to statement timeout/u, "live side");
        assert.ok(Date.now() - started < 20_000, "live side stopped within the limit");
      }
      assert.equal(await states(), had, "nothing recorded");
      assert.equal(await runtimeConnects(), true, "and the freeze was lifted");
      const locking = await tool("restore-then-lock.mjs", `execFileSync("pg_restore", args, { stdio: "inherit" });
const { spawn } = await import("node:child_process");
const held = spawn("psql", ["-qd", db, "-c", "BEGIN; LOCK TABLE control_plane.tenant IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(60);"], { detached: true, stdio: "ignore" });
held.unref();
for (let i = 0; i < 100; i += 1) {
  const granted = execFileSync("psql", ["-tAqd", db, "-c", "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'tenant' AND l.mode = 'AccessExclusiveLock' AND l.granted"]).toString().trim();
  if (granted !== "0") break;
  await new Promise(resolve => setTimeout(resolve, 100));
}`);
      const started = Date.now();
      await assert.rejects(update(all, { limits: short, tools: { pgRestore: locking } }), /lock timeout/u, "copy side");
      assert.ok(Date.now() - started < 30_000, "copy side stopped within the limit");
      assert.equal(await states(), had, "nothing recorded");
      await control.query(`DROP DATABASE IF EXISTS ${BACKUP_COPY} WITH (FORCE)`);
      await client.query("GRANT CREATE ON DATABASE jobguard_v2_local TO jobguard_v2_queue");
      assert.deepEqual(await update(all), []);
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
    });

    await t.test("refuses a pilot database without a ledger, and outside pilot mode", async () => {
      await client.query("BEGIN");
      await client.query(`DROP TABLE ${LEDGER}`);
      await assert.rejects(update(all), /no migration ledger/u);
      await client.query("ROLLBACK");
      await assert.rejects(updatePilot(client, targets, { backupDir: await newDumpDir(), databaseUrl: liveUrl, openCopy, plan: all }, { JOBGUARD_ENV: "synthetic_demo" }), /requires JOBGUARD_ENV=pilot_no_charge/u);
    });

    await t.test("A13.7/Q1 A13.16: a queue schema step that fails is not skipped; after the restore it completes", async () => {
      // The queue schema is behind (as when a release moves graphile-worker): graphile-worker's last migration (000018)
      // undone for real, its dropped trigger and function put back, so running it again works.
      await client.query(`DELETE FROM graphile_worker.migrations WHERE id = 18;
        CREATE FUNCTION graphile_worker.tg_jobs__after_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        ALTER FUNCTION graphile_worker.tg_jobs__after_insert() OWNER TO jobguard_v2_queue;
        CREATE TRIGGER _900_after_insert AFTER INSERT ON graphile_worker._private_jobs FOR EACH ROW EXECUTE FUNCTION graphile_worker.tg_jobs__after_insert()`);
      // Q7 A13.8: a queue server that accepts the connection and never answers fails within the connect limit,
      // not for ever, and the update is marked failed like any other failure.
      const held = [];
      const silent = createServer(socket => { held.push(socket); });
      await new Promise(resolve => silent.listen(0, "127.0.0.1", resolve));
      try {
        // Review Q9: the queue step connects as the update's own login (the write freeze keeps the queue login out).
        const stalled = `postgresql://postgres:x@127.0.0.1:${silent.address().port}/jobguard_v2_local`;
        const started = Date.now();
        let timer;
        const unbounded = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("still waiting after 120 s: not bounded")), 120_000); });
        await assert.rejects(Promise.race([updatePilot(client, targets,
          { backupDir: await newDumpDir(), databaseUrl: liveUrl, openCopy, plan: all, allowlist: reviews, limits: { ...LIMITS, connectMs: 2_000 }, queueUrl: stalled }), unbounded])
          .finally(() => clearTimeout(timer)), /timeout.*marked failed/isu);
        assert.ok(Date.now() - started < 120_000, "bounded");
        assert.equal(await lastState(), "failed");
      } finally { for (const socket of held) socket.destroy(); silent.close(); }
      await restore();
      const broken = liveUrl.replace(superPassword, "wrong-password");
      await assert.rejects(updatePilot(client, targets, { backupDir: await newDumpDir(), databaseUrl: liveUrl, openCopy, plan: all, allowlist: reviews, queueUrl: broken }), /password authentication failed.*marked failed/su);
      assert.equal(await lastState(), "failed");
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
      await assert.rejects(update(all), /an earlier update \d+ is failed/u);
      await restore();
      // Review BA29: a queue connection that can't take the queue role (or the update's mark) is never handed to
      // graphile-worker: its migrations don't run as the superuser, and the update fails like any other failure.
      await assert.rejects(updatePilot(client, targets, { backupDir: await newDumpDir(), databaseUrl: liveUrl, openCopy, plan: all, allowlist: reviews, queueRole: "jobguard_v2_no_such_role" }),
        /queue connection could not take the queue role.*jobguard_v2_no_such_role.*marked failed/su);
      assert.equal((await client.query("SELECT max(id)::int AS id FROM graphile_worker.migrations")).rows[0].id, 17, "graphile-worker's migrations did not run");
      assert.equal(await lastState(), "failed");
      await restore();
      assert.equal(await runtimeHold(), null);
      assert.deepEqual(await update(all), []);
      assert.equal((await client.query("SELECT max(id)::int AS id FROM graphile_worker.migrations")).rows[0].id, 18, "the queue schema step ran");
      // Run by the update's own login as the queue role (review Q9): what it made belongs to the queue login.
      assert.deepEqual((await client.query(`SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'graphile_worker' AND c.relowner <> 'jobguard_v2_queue'::regrole
        UNION ALL SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'graphile_worker' AND p.proowner <> 'jobguard_v2_queue'::regrole`)).rows, [], "every queue object belongs to the queue login");
      assert.equal(await lastState(), "done");
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
    });

    await t.test("Q8 A13.8: a stopped updater's container and sessions are ended by update.sh's own cleanup, bounded; the hold and the recovery recover", async () => {
      const sleepy = migration("2996_ph3_sleep.sql", "BEGIN;\nCREATE TABLE app.ph3_sleep (id int);\nSELECT pg_sleep(300);\nCOMMIT;\n");
      const planFile = join(root, "kill-plan.json");
      await writeFile(planFile, JSON.stringify([...all, sleepy]));
      const child = join(root, "kill-updater.mjs");
      await writeFile(child, `
        import { readFileSync } from "node:fs";
        import { updatePilot, withLimits } from ${JSON.stringify(new URL("./pilot-update.mjs", import.meta.url).href)};
        import { Client, Pool } from ${JSON.stringify(new URL("../../packages/db/node_modules/pg/esm/index.mjs", import.meta.url).href)};
        const [live, copy, backupDir, plan] = process.argv.slice(2);
        const pool = new Pool({ connectionString: withLimits(live), max: 1 });
        const client = await pool.connect();
        const openCopy = async () => { const other = new Client({ connectionString: withLimits(copy) }); await other.connect(); return other; };
        await updatePilot(client, ${JSON.stringify(targets)}, { backupDir, databaseUrl: live, openCopy, plan: JSON.parse(readFileSync(plan, "utf8")), allowlist: {} },
          { JOBGUARD_ENV: "pilot_no_charge" });`);
      // docker, as deploy/pilot/update-cleanup.sh calls it: "rm -f" ends the updater (as removing its container
      // does) and "ps" then finds nothing; "compose ... exec postgres psql" runs psql against this test server. With
      // SHIM_HANG set, rm and ps never answer, like a stalled Docker daemon.
      const shims = join(root, "shims");
      await mkdir(shims);
      await writeFile(join(shims, "docker"), `#!/usr/bin/env bash
case "$1" in
  rm|ps)
    [[ -n "\${SHIM_HANG:-}" ]] && exec sleep 600
    [[ "$1" == rm && -f "$SHIM_PIDFILE" ]] && kill -9 "$(cat "$SHIM_PIDFILE")" 2>/dev/null
    exit 0 ;;
  compose)
    while [[ $# -gt 0 && "$1" != psql ]]; do shift; done; shift
    args=()
    while [[ $# -gt 0 ]]; do case "$1" in -U|-d) shift 2 ;; *) args+=("$1"); shift ;; esac; done
    exec psql -d postgres "\${args[@]}" ;;
esac
exit 2
`);
      await chmod(join(shims, "docker"), 0o755);
      const cleanupScript = new URL("../../deploy/pilot/update-cleanup.sh", import.meta.url).pathname;
      const pidFile = join(root, "updater.pid");
      const host = (script, extra = {}) => new Promise(resolve => {
        const started = Date.now();
        const bash = spawn("bash", ["-c", script], { cwd: root, env: { PATH: `${shims}:${process.env.PATH}`, PGHOST: "127.0.0.1", PGPORT: String(v2Port),
          PGUSER: "postgres", PGPASSWORD: superPassword, SHIM_PIDFILE: pidFile, CLEANUP: cleanupScript, ...extra } });
        let err = "";
        bash.stderr.on("data", chunk => { err += chunk; });
        bash.on("close", code => resolve({ code, err, ms: Date.now() - started }));
      });
      const left = async () => (await control.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'jobguard-pilot-update'")).rows[0].n;

      const backupDir = await newDumpDir();
      // This process's own session in the live database is closed first (the updater's write freeze would end it,
      // review Q11), and opened again once the updater is gone.
      client.release(); client = undefined;
      await endPools(admin); admin = undefined;
      const updater = spawn(process.execPath, [child, liveUrl, url(BACKUP_COPY), backupDir, planFile], { stdio: "ignore" });
      await writeFile(pidFile, String(updater.pid));
      try {
        const sleeping = async () => (await control.query(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE application_name = 'jobguard-pilot-update' AND query LIKE '%pg_sleep%' AND state = 'active'`)).rows[0].n;
        for (let i = 0; i < 240 && await sleeping() === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 500));
        assert.equal(await sleeping(), 1, "the updater is part-way through the migration");
        // update.sh's exit handler: the container goes (the updater is killed) but its database session would sleep
        // on; the cleanup ends it, counting only terminations that worked, and confirms none is left.
        const cleaned = await host(`set -euo pipefail; source "$CLEANUP"; end_updater jobguard-pilot-update-test`);
        assert.equal(cleaned.code, 0, cleaned.err);
        assert.match(cleaned.err, /ended 1 database session\(s\) the updater left/u);
        assert.equal(await left(), 0, "no database session of the stopped updater is left");
      } finally {
        updater.kill("SIGKILL");
        admin = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
        client = await admin.connect();
      }
      assert.equal(await exists("app.ph3_sleep"), false, "its half-run migration rolled back");
      assert.equal(await lastState(), "running", "the stopped run is still recorded as running");

      // A real time limit and the real exit handler, with a Docker daemon that never answers: the handler still ends
      // the orphaned session, says what it could not check, and the whole exit takes a bounded time.
      const orphan = new Client({ ...connection, database: "jobguard_v2_local", application_name: "jobguard-pilot-update" });
      await orphan.connect();
      orphan.on("error", () => undefined);
      const sleeping = orphan.query("SELECT pg_sleep(300)").catch(error => error);
      const stalled = await host(`set -euo pipefail; source "$CLEANUP"
        trap 'end_updater jobguard-pilot-update-stalled || echo "cleanup could not confirm everything" >&2' EXIT
        timeout 2 sleep 60`, { SHIM_HANG: "1", UPDATER_CLEANUP_LIMIT: "2" });
      assert.equal(stalled.code, 124, "the script ends with the time limit's status");
      assert.match(stalled.err, /could not check that the updater container jobguard-pilot-update-stalled is gone/u);
      assert.match(stalled.err, /ended 1 database session\(s\) the updater left/u);
      assert.match(stalled.err, /cleanup could not confirm everything/u);
      assert.ok(stalled.ms < 30_000, `bounded (${stalled.ms} ms)`);
      assert.match(String((await sleeping)?.message), /terminat/u);
      await orphan.end().catch(() => undefined);
      assert.equal(await left(), 0);

      // The hold: no update, and no app start, until the recovery has put back the database from before that run.
      await assert.rejects(update(all), /an earlier update \d+ is running/u);
      dumpDir = backupDir;
      await restore();
      assert.equal(await lastState(), "recovered");
      assert.deepEqual(await update(all), [], "after the recovery the next update runs (nothing pending, so nothing recorded)");
      assert.equal(await lastState(), "recovered");
      assert.equal(await runtimeHold(), null);
    });

    await t.test("PH3-LATER-Q13 (4): an earlier copy whose last session is just going is dropped after a short wait; one that stays is refused", async () => {
      await control.query("CREATE DATABASE jobguard_v2_recovering");
      await control.query(`COMMENT ON DATABASE jobguard_v2_recovering IS '${DISPOSABLE}'`);
      const stays = await openDatabase("jobguard_v2_recovering");
      try {
        await assert.rejects(dropDisposable(control, "jobguard_v2_recovering", { waitMs: 1_000 }), /1 session\(s\) are connected to the earlier copy jobguard_v2_recovering: refused, nothing dropped/u);
      } finally { await stays.end(); }
      const going = await openDatabase("jobguard_v2_recovering");
      const ended = new Promise(resolve => setTimeout(() => resolve(going.end()), 1_500));
      await dropDisposable(control, "jobguard_v2_recovering");
      await ended;
      assert.equal((await control.query("SELECT count(*)::int AS n FROM pg_database WHERE datname = 'jobguard_v2_recovering'")).rows[0].n, 0, "dropped once it had gone");
    });

    await t.test("BA29: a column dropped from the middle of a table doesn't make the next update refuse its backup", async () => {
      const gap = migration("2996_ph3_gap.sql", "BEGIN;\nCREATE TABLE app.ph3_gap (a int, b int, c int);\nALTER TABLE app.ph3_gap DROP COLUMN b;\nCOMMIT;\n");
      await review(gap);
      assert.deepEqual(await update([...all, gap]), ["v2:2996_ph3_gap.sql"]);
      const next = migration("2997_ph3_after_gap.sql", "BEGIN;\nCOMMENT ON TABLE app.ph3_gap IS 'after the gap';\nCOMMIT;\n");
      await review(next);
      assert.deepEqual(await update([...all, gap, next]), ["v2:2997_ph3_after_gap.sql"], "its dump restores with c as the 2nd column and compares equal");
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    await endPools(identityPool, admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});
