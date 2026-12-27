// PH-3: the pilot update route on an isolated real PostgreSQL cluster with the V2 server shape (port 56432, data
// directory ending /.jobguard/v2/postgres). Like pilot.integration.test.mjs it skips while a V2 launcher holds the
// port, and CI runs it after stopping the launcher (V2_PILOT_ISOLATED=1), where a busy port fails.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Client, Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { deploymentMode, provisionPilot } from "./pilot-bootstrap.mjs";
import {
  BACKUP_COPY, LEDGER, LIMITS, checkBackupFile, firmSeparationProblems, copyStamp, migrationStatements, openTransaction, pendingMigrations, pilotMigrationPlan,
  refuseSharedMigrations, securityChanges, securitySnapshot, splitStatements, unreviewedChanges, updatePilot, v2Transaction, withLimits,
} from "./pilot-update.mjs";
import { UPDATE_STATE, sha256, verifyPilotLedger } from "./pilot-ledger.mjs";
import { updateHold } from "./pilot-update-gate.mjs";
import { endPools } from "./test/end-pools.mjs";
import { inviteFirstOwner } from "./pilot-operator.mjs";
import { crossFirmProblems, linkedFirms } from "./firm-lock/cross-firm-probe.mjs";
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

test("PH-3 unit: the backup file must be a fresh pg_dump -Fc of jobguard_v2_local; there is no header-only pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jobguard-ph3-backup-"));
  try {
    await assert.rejects(checkBackupFile(undefined), /no backup/u);
    await assert.rejects(checkBackupFile(join(dir, "missing.dump")), /does not exist/u);
    const text = join(dir, "text.sql");
    await writeFile(text, `-- PostgreSQL database dump\n${"x".repeat(100)}jobguard_v2_local`);
    await assert.rejects(checkBackupFile(text), /not a pg_dump -Fc/u);
    const other = join(dir, "other.dump");
    await writeFile(other, `PGDMP${"\0".repeat(80)}jobguard_synthetic_demo`);
    await assert.rejects(checkBackupFile(other), /not a pg_dump -Fc of jobguard_v2_local/u);
    // A header that looks right is only the start: it returns the checksum the restored copy must carry.
    const good = join(dir, "good.dump");
    await writeFile(good, `PGDMP${"\0".repeat(80)}jobguard_v2_local`);
    assert.equal(await checkBackupFile(good), createHash("sha256").update(await readFile(good)).digest("hex"));
    // Q1: the checksum is read as a stream, so a dump bigger than one read is hashed whole.
    const big = join(dir, "big.dump");
    const bytes = Buffer.concat([Buffer.from(`PGDMP${"\0".repeat(80)}jobguard_v2_local`), Buffer.alloc(3 << 20, 7)]);
    await writeFile(big, bytes);
    assert.equal(await checkBackupFile(big), createHash("sha256").update(bytes).digest("hex"));
    const old = new Date(Date.now() - 7 * 3600_000);
    await utimes(good, old, old);
    await assert.rejects(checkBackupFile(good), /older than 6 hours/u);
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

test("PH-3 unit: connections the update doesn't open itself carry the lock and statement limits", async () => {
  const parsed = new Client({ connectionString: withLimits("postgresql://q:p@127.0.0.1:5432/jobguard_v2_local") }).connectionParameters;
  assert.equal(parsed.options, "-c lock_timeout=30s -c statement_timeout=15min");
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
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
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

    // What deploy/pilot/update.sh does before the update: a real pg_dump -Fc, restored whole into a separate copy on
    // the same server, stamped with the dump's checksum, this server's identity and when it was taken.
    const dump = join(root, "pre-update.dump");
    const backup = (file = dump) => execFileSync("pg_dump", ["--format=custom", `--file=${file}`, `--dbname=${url("jobguard_v2_local")}`], { stdio: "pipe" });
    const now = () => new Date().toISOString().replace(/\.\d+Z$/u, "Z");
    const makeCopy = async (file = dump, { sha, sysid = systemId, taken = now() } = {}) => {
      await control.query(`DROP DATABASE IF EXISTS ${BACKUP_COPY}`);
      await control.query(`CREATE DATABASE ${BACKUP_COPY} TEMPLATE template0`);
      execFileSync("pg_restore", ["--exit-on-error", "--single-transaction", `--dbname=${url(BACKUP_COPY)}`, file], { stdio: "pipe" });
      const stamp = copyStamp({ sha: sha ?? createHash("sha256").update(await readFile(file)).digest("hex"), systemId: sysid, taken });
      await control.query(`COMMENT ON DATABASE ${BACKUP_COPY} IS '${stamp}'`);
    };
    const openCopy = async () => { const other = new Client({ ...connection, database: BACKUP_COPY }); await other.connect(); return other; };
    const fresh = async () => { backup(); await makeCopy(); };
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
    const update = (plan, options = {}) => updatePilot(client, targets, { backup: dump, openCopy, plan, allowlist: reviews, ...options });
    const exists = async relation => (await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [relation])).rows[0].present;
    const ledgerCount = async () => (await client.query(`SELECT count(*)::int AS n FROM ${LEDGER}`)).rows[0].n;
    const lastState = async () => (await client.query(`SELECT state FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`)).rows[0]?.state ?? null;
    const runtimeHold = async () => {
      const runtime = new Client({ host: "127.0.0.1", port: v2Port, user: "jobguard_runtime", password: targets.runtimePassword, database: "jobguard_v2_local" });
      await runtime.connect();
      try { return await updateHold(runtime); } finally { await runtime.end(); }
    };
    // The runbook's restore (section 7): drop the database and recreate it from the pre-update dump, grants and all.
    const restore = async (file = dump) => {
      client.release(); client = undefined;
      await endPools(admin); admin = undefined;
      await control.query("DROP DATABASE jobguard_v2_local WITH (FORCE)");
      execFileSync("pg_restore", ["--create", "--exit-on-error", `--dbname=${url("postgres")}`, file], { stdio: "pipe" });
      admin = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
      client = await admin.connect();
    };
    const afterFailure = join(root, "after-failure.dump");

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
      const firms = await linkedFirms(client);
      assert.equal(firms.length, 2, "both firms have a live sign-in to bind with");
      await client.query("BEGIN");
      try {
        const clean = await crossFirmProblems(client, firms);
        assert.deepEqual([clean.problems, clean.unbound], [[], []]);
        assert.ok(!clean.unproven.includes("app.job"), "each firm sees its own job");
        // The probe is not blind: with app.job's firm lock gone, firm A reads firm B's job.
        await client.query("DROP POLICY v2_practice_firm ON app.job");
        const open = await crossFirmProblems(client, firms);
        assert.ok(open.problems.some(problem => problem.startsWith("app.job: ")), open.problems.join(" | "));
      } finally { await client.query("ROLLBACK"); }
    });

    // Firm data the update must not touch (as P1b's first firm would add).
    await client.query("INSERT INTO control_plane.tenant(id) VALUES ('22222222-2222-4222-8222-222222222222'), ('33333333-3333-4333-8333-333333333333')");
    const before = await firmRows(client);

    await t.test("refuses without a backup, or with a backup nobody restored, before touching anything", async () => {
      await assert.rejects(updatePilot(client, targets, { plan: [...release, probe()], openCopy, allowlist: {} }), /no backup/u);
      backup();
      await assert.rejects(update([...release, probe()]), /has not been restored into jobguard_v2_update_check/u);
      assert.equal(await exists("app.ph3_update_probe"), false);
      assert.equal(await lastState(), null);
    });

    await t.test("refuses a backup that is cut short, from another file, from another server, too old, or holding old data", async () => {
      backup();
      const whole = await readFile(dump);
      const cut = join(root, "cut.dump");
      await writeFile(cut, whole.subarray(0, Math.floor(whole.length * 0.6)));
      await assert.rejects(makeCopy(cut), /pg_restore|Command failed/u, "a cut-short dump can't be restored whole");
      await makeCopy(dump);
      await assert.rejects(update([...release, probe()], { backup: cut }), /restored from a different file than the backup given/u);
      await makeCopy(dump, { sysid: "1234567890" });
      await assert.rejects(update([...release, probe()]), /taken on a different PostgreSQL server/u);
      await makeCopy(dump, { taken: new Date(Date.now() - 7 * 3600_000).toISOString().replace(/\.\d+Z$/u, "Z") });
      await assert.rejects(update([...release, probe()]), /older than 6 hours/u);
      // A real backup of this server, taken before the latest change: it no longer holds the live data.
      await makeCopy(dump);
      await client.query("INSERT INTO control_plane.tenant(id) VALUES ('44444444-4444-4444-8444-444444444444')");
      await assert.rejects(update([...release, probe()]), /restored backup does not hold the live data \(control_plane\.tenant/u);
      await client.query("DELETE FROM control_plane.tenant WHERE id = '44444444-4444-4444-8444-444444444444'");
      // Q1 A13.6: the same rows are not enough; the copy must have the live database's structure and security too.
      backup();
      await makeCopy(dump);
      const copyAdmin = await openCopy();
      try { await copyAdmin.query("CREATE POLICY ph3_copy_only ON app.job FOR SELECT TO jobguard_runtime USING (false)"); } finally { await copyAdmin.end(); }
      await assert.rejects(update([...release, probe()]), /does not have the live database's structure \(policy:app\.job\.ph3_copy_only\)/u);
      assert.equal(await exists("app.ph3_update_probe"), false);
      assert.equal(await lastState(), null);
    });

    await t.test("applies only the one new migration, in a transaction with its ledger row; firm rows unchanged", async () => {
      await fresh();
      const applied = await update([...release, probe()]);
      assert.deepEqual(applied, ["v2:2999_ph3_update_probe.sql"]);
      assert.ok(await exists("app.ph3_update_probe"));
      assert.equal(await ledgerCount(), release.length + 1);
      assert.deepEqual(await firmRows(client), before);
      assert.equal(await deploymentMode(client), "pilot");
      assert.equal(await lastState(), "done");
      assert.equal((await control.query("SELECT 1 FROM pg_database WHERE datname = $1", [BACKUP_COPY])).rowCount, 0, "the checked copy is dropped");
    });

    await t.test("a second run applies nothing and changes nothing", async () => {
      await fresh();
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      assert.deepEqual(await update([...release, probe()]), []);
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
    });

    await t.test("Q1: a pilot bootstrapped before the update state gets it from the update, keeping ledger, marker and data", async () => {
      const ledger = (await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows;
      await client.query(`DROP FUNCTION public.jobguard_v2_pilot_update_blocked(); DROP TABLE ${UPDATE_STATE}`);
      assert.match(await runtimeHold(), /no update state yet \(deploy\/pilot\/update\.sh adds it/u, "the start gate holds the apps meanwhile");
      await fresh();
      assert.deepEqual(await update([...release, probe()]), []);
      assert.equal(await runtimeHold(), null, "the gate opens once the update has added the state");
      assert.deepEqual((await client.query(`SELECT kind,name,sha256,applied_at FROM ${LEDGER} ORDER BY kind,name`)).rows, ledger);
      assert.deepEqual(await firmRows(client), before);
      assert.equal(await deploymentMode(client), "pilot");
      for (const role of ["jobguard_runtime", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,$2,'SELECT') AS allowed", [role, UPDATE_STATE])).rows[0].allowed, false);
      }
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
      await fresh();
      const half = migration("2996_ph3_half.sql", "BEGIN;\nCREATE TABLE app.ph3_half (id int);\nSELECT 1 / 0;\nCOMMIT;\n");
      await assert.rejects(update([...release, probe(), half], { allowlist: { [probe().name]: reviews[probe().name] } }), /division by zero.*marked failed.*restore the pre-update backup/su);
      assert.equal(await exists("app.ph3_half"), false);
      assert.equal(await ledgerCount(), release.length + 1, "no ledger row without its migration");
      assert.equal(await lastState(), "failed");
      assert.match(await runtimeHold(), /is failed since .*division by zero/u, "the start gate holds the apps");
      // Retrying, even with the file fixed, is refused until the pre-update backup is restored.
      backup(afterFailure);
      await makeCopy(afterFailure);
      await assert.rejects(update([...release, probe(), fixed], { backup: afterFailure }), /an earlier update \d+ is failed/u);
      await restore();
      assert.notEqual(await lastState(), "failed", "the restore took the failed record back");
      assert.equal(await runtimeHold(), null);
      await fresh();
      assert.deepEqual(await update([...release, probe(), fixed]), ["v2:2996_ph3_half.sql"]);
      assert.deepEqual(await firmRows(client), before);
    });
    const applied = [...release, probe(), fixed];

    await t.test("Q1 A13.16: when the first of two new migrations commits and the second fails, the restore takes both back", async () => {
      await fresh();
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

    await t.test("Q1: a role, membership or per-role setting change is refused even when reviewed (a restore can't undo it)", async () => {
      await fresh();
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

    await t.test("Q1 A13.12/A13.16: an updater killed mid-run holds everything, and its CREATE grant is still taken back", async () => {
      backup();
      // What a killed updater leaves: a 'running' row and the queue login's temporary CREATE.
      await client.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, state) VALUES ($1, $1, 'running')`, ["a".repeat(64)]);
      await client.query("GRANT CREATE ON DATABASE jobguard_v2_local TO jobguard_v2_queue");
      assert.match(await runtimeHold(), /is running since/u);
      await makeCopy(dump);
      await assert.rejects(update(applied), /an earlier update \d+ is running/u);
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false,
        "revoked although the update was refused");
      await restore();
      assert.equal(await runtimeHold(), null);
      await fresh();
      assert.deepEqual(await update(applied), []);
    });

    await t.test("A13.1/A13.2: a routine change nobody reviewed is rolled back, even when a comment names it, and holds", async () => {
      await fresh();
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
      backup(afterFailure);
      await makeCopy(afterFailure);
      await assert.rejects(update(applied, { backup: afterFailure }), /an earlier update \d+ is failed/u);
      await restore();
    });

    const reviewed = migration("2997_ph3_reviewed.sql", "BEGIN;\nGRANT SELECT ON app.ph3_update_probe TO jobguard_migration;\nCOMMIT;\n");
    await t.test("A13.3: a new permissive policy, a PUBLIC grant and a role membership are each caught; a reviewed change passes", async () => {
      await fresh();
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
      await fresh();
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
      await fresh();
      assert.deepEqual(await update([...applied, reviewed], { allowlist: { ...reviews, [reviewed.name]: { sha256: reviewed.sha256, objects: expected } } }), ["v2:2997_ph3_reviewed.sql"]);
      assert.equal(await lastState(), "done");
    });
    const all = [...applied, reviewed];

    await t.test("A13.8/A13.12: the lock wait is bounded, and a CREATE grant left by an interrupted update is taken back", async () => {
      const other = new Pool({ ...connection, database: "jobguard_v2_local", max: 1 });
      try {
        await other.query("SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))");
        await fresh();
        const started = Date.now();
        await assert.rejects(update(all, { limits: { ...LIMITS, lockWaitMs: 500 } }), /another bootstrap or update holds the database lock/u);
        assert.ok(Date.now() - started < 10_000);
        await other.query("SELECT pg_advisory_unlock(hashtext('jobguard_v2_local_bootstrap'))");
      } finally { await endPools(other); }
      // Q1 A13.8: a table lock held elsewhere stops the backup check (live side, then the copy's side) within the
      // limit, before anything is recorded or changed.
      const short = { ...LIMITS, lockTimeout: "1s" };
      const states = async () => (await client.query(`SELECT count(*)::int AS n FROM ${UPDATE_STATE}`)).rows[0].n;
      const had = await states();
      for (const side of ["jobguard_v2_local", BACKUP_COPY]) {
        await fresh();
        const blocker = new Client({ ...connection, database: side });
        await blocker.connect();
        try {
          await blocker.query("BEGIN; LOCK TABLE control_plane.tenant IN ACCESS EXCLUSIVE MODE");
          const started = Date.now();
          await assert.rejects(update(all, { limits: short }), /lock timeout/u, side);
          assert.ok(Date.now() - started < 20_000, `${side} stopped within the limit`);
        } finally { await blocker.query("ROLLBACK").catch(() => undefined); await blocker.end(); }
        assert.equal(await states(), had, "nothing recorded");
      }
      await control.query(`DROP DATABASE IF EXISTS ${BACKUP_COPY}`);
      await client.query("GRANT CREATE ON DATABASE jobguard_v2_local TO jobguard_v2_queue");
      await fresh();
      assert.deepEqual(await update(all), []);
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
    });

    await t.test("refuses a pilot database without a ledger, and outside pilot mode", async () => {
      await client.query("BEGIN");
      await client.query(`DROP TABLE ${LEDGER}`);
      await assert.rejects(update(all), /no migration ledger/u);
      await client.query("ROLLBACK");
      await assert.rejects(updatePilot(client, targets, { backup: dump, openCopy, plan: all }, { JOBGUARD_ENV: "synthetic_demo" }), /requires JOBGUARD_ENV=pilot_no_charge/u);
    });

    await t.test("A13.7/Q1 A13.16: a queue schema step that fails is not skipped; after the restore it completes", async () => {
      // The queue schema is behind (as when a release moves graphile-worker): graphile-worker's last migration (000018)
      // undone for real, its dropped trigger and function put back, so running it again works.
      await client.query(`DELETE FROM graphile_worker.migrations WHERE id = 18;
        CREATE FUNCTION graphile_worker.tg_jobs__after_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        ALTER FUNCTION graphile_worker.tg_jobs__after_insert() OWNER TO jobguard_v2_queue;
        CREATE TRIGGER _900_after_insert AFTER INSERT ON graphile_worker._private_jobs FOR EACH ROW EXECUTE FUNCTION graphile_worker.tg_jobs__after_insert()`);
      await fresh();
      const behind = join(root, "queue-behind.dump");
      backup(behind);
      const broken = { ...targets, graphileUrl: targets.graphileUrl.replace(password("queue"), "wrong-password") };
      await assert.rejects(updatePilot(client, broken, { backup: dump, openCopy, plan: all, allowlist: reviews }), /password authentication failed.*marked failed/su);
      assert.equal(await lastState(), "failed");
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
      backup(afterFailure);
      await makeCopy(afterFailure);
      await assert.rejects(update(all, { backup: afterFailure }), /an earlier update \d+ is failed/u);
      await restore(behind);
      assert.equal(await runtimeHold(), null);
      await fresh();
      assert.deepEqual(await update(all), []);
      assert.equal((await client.query("SELECT max(id)::int AS id FROM graphile_worker.migrations")).rows[0].id, 18, "the queue schema step ran");
      assert.equal(await lastState(), "done");
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue', 'jobguard_v2_local', 'CREATE') AS c")).rows[0].c, false);
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    await endPools(identityPool, admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});
