// FM-R1: the pilot restore drill against two throwaway PostgreSQL servers ("live" and "scratch"): back up, change live,
// restore into scratch, check and report. Also: it refuses the live server and a scratch database holding pilot data.
// It uses a small stand-in schema (the real one is checked by the H2 backup-restore test), and never the launcher's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { DATABASE, drill, inFlight, runChecks } from "./pilot-restore-drill.mjs";

const user = "drill_admin", password = "drill-test-only-0123456789";
const tools = "/usr/lib/postgresql/16/bin";
// The pilot host's PG16 client tools; CI's runner image has them at the same place.
const run = (command, args, options) => spawnSync(command.includes("/") ? command : join(tools, command), args, options);
const FIRM_A = "a0000000-0000-4000-8000-00000000000a", FIRM_B = "b0000000-0000-4000-8000-00000000000b";
const SCHEMA = `
  CREATE ROLE drill_runtime NOLOGIN;
  CREATE SCHEMA app; GRANT USAGE ON SCHEMA app TO drill_runtime;
  CREATE TABLE app.v2_deployment(mode text NOT NULL);
  CREATE TABLE app.job(id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
  ALTER TABLE app.job ENABLE ROW LEVEL SECURITY; ALTER TABLE app.job FORCE ROW LEVEL SECURITY;
  CREATE POLICY job_firm ON app.job TO drill_runtime USING (tenant_id = current_setting('app.tenant_id')::uuid);
  GRANT SELECT ON app.job TO drill_runtime;
  CREATE TABLE app.customer_invoice(id bigserial PRIMARY KEY, job_id bigint NOT NULL REFERENCES app.job(id),
    total_pence bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp());
  CREATE TABLE app.action_outbox(id uuid PRIMARY KEY, adapter text NOT NULL, status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp());
  CREATE TABLE app.evidence_object(id bigserial PRIMARY KEY, object_key text NOT NULL,
    server_received_at timestamptz NOT NULL DEFAULT clock_timestamp());
  CREATE SCHEMA graphile_worker; CREATE TABLE graphile_worker._private_jobs(id bigserial PRIMARY KEY, task text NOT NULL);
  INSERT INTO app.v2_deployment VALUES ('pilot');`;

let root, live, scratch, livePool, livePort, scratchPort;
const url = (port, database = DATABASE) => `postgresql://${user}:${password}@127.0.0.1:${port}/${database}`;
async function server(name, port) {
  const instance = new EmbeddedPostgres({ databaseDir: join(root, name), port, user, password, persistent: false,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories="],
    onLog: () => {} });
  await instance.initialise(); await instance.start(); await instance.createDatabase(DATABASE);
  return instance;
}

let dump, backupAt, keyFile;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "jobguard-fmr1-"));
  await chmod(root, 0o755);
  livePort = await freePort(57100, 200); live = await server("live", livePort);
  scratchPort = await freePort(57300, 200); scratch = await server("scratch", scratchPort);
  livePool = new Pool({ connectionString: url(livePort), max: 1 });
  await livePool.query(SCHEMA);
  // Before the backup: two firms' jobs, one invoice each, an outbox action still pending, a queued job, one photo.
  await livePool.query(`INSERT INTO app.job(tenant_id) VALUES ($1),($2)`, [FIRM_A, FIRM_B]);
  await livePool.query(`INSERT INTO app.customer_invoice(job_id,total_pence) VALUES (1,12000),(2,34500)`);
  await livePool.query(`INSERT INTO app.action_outbox(id,adapter,status) VALUES ('00000000-0000-4000-8000-0000000000a1','fake_email','pending'),
    ('00000000-0000-4000-8000-0000000000a2','fake_email','succeeded')`);
  await livePool.query(`INSERT INTO graphile_worker._private_jobs(task) VALUES ('execute_outbox')`);
  await livePool.query(`INSERT INTO app.evidence_object(object_key) VALUES ('firm-a/photo-1.jpg')`);
  dump = join(root, "db.dump");
  const dumped = run("pg_dump", ["-Fc", `--file=${dump}`, `--dbname=${url(livePort)}`], { encoding: "utf8" });
  assert.equal(dumped.status, 0, dumped.stderr);
  backupAt = new Date();
  await new Promise(resolve => setTimeout(resolve, 20));
  // After the backup: the pending email goes out, and a new job, invoice and payment-like invoice row arrive.
  await livePool.query(`UPDATE app.action_outbox SET status='succeeded' WHERE id='00000000-0000-4000-8000-0000000000a1'`);
  await livePool.query(`INSERT INTO app.job(tenant_id) VALUES ($1)`, [FIRM_A]);
  await livePool.query(`INSERT INTO app.customer_invoice(job_id,total_pence) VALUES (3,9900)`);
  keyFile = join(root, "objects.txt");
  await writeFile(keyFile, "firm-a/photo-1.jpg\nfirm-b/orphan-upload.jpg\n");
  // The scratch server has the roles the pilot bootstrap would make (they live outside the dump).
  const scratchAdmin = new Pool({ connectionString: url(scratchPort, "postgres"), max: 1 });
  try { await scratchAdmin.query("CREATE ROLE drill_runtime NOLOGIN"); } finally { await scratchAdmin.end(); }
});
after(async () => {
  await livePool?.end();
  await live?.stop(); await scratch?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

test("FM-R1: the drill restores into scratch, passes its checks and reports what was in flight", { timeout: 120_000 }, async () => {
  const reportDir = join(root, "reports");
  const result = await drill({ scratch: url(scratchPort), live: url(livePort), dump, backupAt, objects: keyFile, "report-dir": reportDir },
    { run, now: () => new Date("2026-12-21T09:00:00Z") });
  assert.equal(result.ok, true, result.report);
  if (process.env.SHOW) console.log(result.report);
  assert.deepEqual(result.checks.map(check => check.ok), [true, true, true, true, true]);
  assert.deepEqual(result.flight.outbox.map(row => row.id), ["00000000-0000-4000-8000-0000000000a1"]);
  assert.deepEqual(result.flight.sentSince.map(row => row.status), ["succeeded"], "the email sent after the backup would go twice");
  assert.equal(result.flight.jobs, 1);
  assert.deepEqual(result.flight.objectsWithoutRow, ["firm-b/orphan-upload.jpg"]);
  assert.deepEqual(result.flight.rowsWithoutObject, []);
  assert.deepEqual(result.flight.moneyAfter.map(row => [row.table, row.rows, row.total_pence]), [["app.customer_invoice", 1, "9900"]]);
  assert.match(result.report, /Result: PASS/u);
  assert.match(result.report, /Data-loss window: \d+ min/u);
  assert.equal(result.path, join(reportDir, "restore-drill-20261221T090000Z.md"));
  assert.equal(await readFile(result.path, "utf8"), result.report);
  // The live server was only read.
  const { rows: [{ n }] } = await livePool.query("SELECT count(*)::int AS n FROM app.job");
  assert.equal(n, 3);
});

test("FM-R1: a row dated before the backup but missing from the copy fails the drill", { timeout: 60_000 }, async () => {
  const restored = new Pool({ connectionString: url(scratchPort), max: 1 });
  const liveRead = new Pool({ connectionString: url(livePort), max: 1 });
  try {
    await restored.query("DELETE FROM app.customer_invoice WHERE id=2");
    const checks = await runChecks(restored, liveRead, backupAt);
    const rows = checks.find(check => /recorded up to the backup/u.test(check.name));
    assert.equal(rows.ok, false);
    assert.match(rows.problems.join("\n"), /app\.customer_invoice: 1 row\(s\) dated before the backup are missing/u);
    // A copy whose firm policy or id sequence differs from live fails too.
    await restored.query("DROP POLICY job_firm ON app.job");
    await restored.query("SELECT setval('app.job_id_seq', 1)");
    const again = await runChecks(restored, liveRead, backupAt);
    assert.match(again.find(check => /Row security/u.test(check.name)).problems.join("\n"), /policies: 1 on live only/u);
    assert.match(again.find(check => /reuse an id/u.test(check.name)).problems.join("\n"), /app\.job_id_seq at 1, app\.job\.id max 2/u);
    const flight = await inFlight(restored, null, backupAt);
    assert.equal(flight.moneyAfter, null, "without live, nothing is claimed about later money");
  } finally { await restored.end(); await liveRead.end(); }
});

test("FM-R1: the drill refuses the live server and a scratch database already holding pilot data", { timeout: 60_000 }, async () => {
  await assert.rejects(drill({ scratch: url(livePort), live: url(livePort), dump, backupAt }, { run }), /scratch target is the live server/u);
  // The copy restored by the first test is marked pilot and holds jobs: a second drill must not drop it.
  await assert.rejects(drill({ scratch: url(scratchPort), live: url(livePort), dump, backupAt }, { run }),
    /already holds data in app\.job/u);
  // Without --live the drill cannot tell the scratch server from the live one, so it refuses.
  await assert.rejects(drill({ scratch: url(scratchPort), dump, backupAt }, { run }), /--live is required/u);
  // A pilot with firms and users but no jobs yet is still live data: it must not be dropped either.
  const copy = new Pool({ connectionString: url(scratchPort), max: 1 });
  try {
    await copy.query("DELETE FROM app.customer_invoice; DELETE FROM app.job");
    await copy.query("CREATE SCHEMA control_plane; CREATE TABLE control_plane.tenant(id uuid PRIMARY KEY)");
    await copy.query("INSERT INTO control_plane.tenant(id) VALUES ($1)", [FIRM_A]);
  } finally { await copy.end(); }
  await assert.rejects(drill({ scratch: url(scratchPort), live: url(livePort), dump, backupAt }, { run }),
    /already holds data in control_plane\.tenant/u);
  const { rows: [{ n }] } = await livePool.query("SELECT count(*)::int AS n FROM app.job");
  assert.equal(n, 3, "live untouched");
});
