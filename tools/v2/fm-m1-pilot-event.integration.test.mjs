// FM-M1 (migration 2350): pilot usage counters on a pilot-marked database, written by the pilot bootstrap's own marker
// path (provisionPilot), so the write path really runs. Uses an isolated real PostgreSQL cluster; it never touches the
// launcher's rehearsal database.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { deploymentMode, provisionPilot } from "./pilot-bootstrap.mjs";
import { formatReport, markAbandonedQuotes, pilotReport, recordAssist } from "./pilot-report.mjs";
import { endPools } from "./test/end-pools.mjs";

const PRACTICE_TENANT = "11111111-1111-4111-8111-111111111111";
const FIRM_A = "a".repeat(64), FIRM_B = "b".repeat(64);
const PILOT_FIRM_A = "4a000000-0000-4000-8000-0000000000a1";
const MEMBER = "6a000000-0000-4000-8000-0000000000a1";
const job = n => `7a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A1, A2, A3, B1] = [job(1), job(2), job(3), job(11)];
const session = n => String(n).repeat(64).slice(0, 64);
const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");

test("FM-M1 2350 real PostgreSQL: pilot events are firm-locked, insert-only, idempotent and off outside the pilot", { timeout: 600_000 }, async t => {
  // The pilot schema step runs every V2 migration, so the cluster takes the V2 server shape (port 56432, a data directory
  // ending /.jobguard/v2/postgres), as pilot.integration does. A running launcher holds 56432: then this skips, unless
  // V2_PILOT_ISOLATED=1 (CI, after stopping the launcher), where a busy port is a failure.
  const root = await mkdtemp(join(tmpdir(), "jobguard-fmm1-"));
  const directory = join(root, ".jobguard", "v2", "postgres");
  await mkdir(join(root, ".jobguard", "v2"), { recursive: true });
  for (const path of [root, join(root, ".jobguard"), join(root, ".jobguard", "v2")]) await chmod(path, 0o755);
  const port = 56432;
  const strict = process.env.V2_PILOT_ISOLATED === "1";
  let free = false;
  for (let waited = 0; !free; waited += 2) {
    free = await freePort(port, 1).catch(() => null) === port;
    if (free || !strict || waited >= 60) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!free) {
    await rm(root, { recursive: true, force: true });
    if (strict) throw new Error("port 56432 is still in use; the isolated FM-M1 test cannot run");
    t.skip("port 56432 is in use (a V2 launcher is running)"); return;
  }
  const secret = name => `fmm1-${name}-isolated-test-only-0123456789`;
  const targets = { runtimePassword: secret("runtime"),
    logins: { identity: secret("identity"), actions: secret("actions"), queue: secret("queue"), shadow: secret("shadow") },
    graphileUrl: `postgresql://jobguard_v2_queue:${secret("queue")}@127.0.0.1:${port}/jobguard_v2_local` };
  const password = "fmm1-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, client, operator;
  const savedMode = process.env.JOBGUARD_ENV;
  try {
    await postgres.initialise();
    await postgres.start();
    const connection = { host: "127.0.0.1", port, user: "postgres", password, max: 2 };
    control = new Pool({ ...connection, database: "postgres" });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, database: "jobguard_v2_local" });
    client = await admin.connect();
    operator = await admin.connect();
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    await provisionPilot(client, targets);
    assert.equal(await deploymentMode(client), "pilot");

    const count = async (where = "true", values = []) =>
      (await client.query(`SELECT count(*)::int AS n FROM app.v2_pilot_event WHERE ${where}`, values)).rows[0].n;
    // A builder's request is bound to the practice tenant (LP-6's request binding, which the API's withTenant writes);
    // the test administrator writes the same row for this transaction. Without it LP-11's tenant policies show no job.
    const bind = () => client.query(`INSERT INTO control_plane.request_binding
        (environment_id, transaction_id, credential_kind, session_ref, tenant_id, actor_id, expires_at)
      SELECT extract(epoch FROM pg_postmaster_start_time())::text || ':' || d.oid::text, pg_current_xact_id(), 'practice',
        $1, $2, $3, clock_timestamp() + interval '1 minute'
      FROM pg_database d WHERE d.datname = current_database()`, ["d".repeat(64), PRACTICE_TENANT, MEMBER]);
    // The writer, called from a bound request as its owning routine runs it (PUBLIC holds nothing).
    const write = async (firm, kind, jobId, sessionRef, { actor = MEMBER, recorder = "builder", draft = null } = {}) => {
      await client.query("BEGIN");
      try {
        await bind();
        await client.query("SET LOCAL ROLE jobguard_migration");
        const { rows: [row] } = await client.query("SELECT app.v2_pilot_event_write($1,$2,$3,$4,$5,$6,$7,$8) AS added",
          [PRACTICE_TENANT, `practice:${firm}`, recorder === "builder" ? actor : null, kind, recorder, jobId, sessionRef, draft]);
        await client.query("COMMIT");
        return row.added;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
    };
    const as = async (role, sql, values = []) => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${role}`);
        return (await client.query(sql, values)).rows;
      } finally { await client.query("ROLLBACK"); }
    };

    // Isolated test-administrator fixtures: two firms' jobs in the shared practice tenant (references off, as the
    // pilot's own capture would have satisfied them), A1's quote accepted 3 days ago, and A's linked sign-in.
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    for (const [id, digest] of [[A1, FIRM_A], [A2, FIRM_A], [A3, FIRM_A], [B1, FIRM_B]]) {
      await client.query(`INSERT INTO app.job (id, tenant_id, title, practice_session_digest, practice_scenario)
        VALUES ($1, $2, 'Pilot job', $3, 'capture')`, [id, PRACTICE_TENANT, digest]);
    }
    await client.query(`INSERT INTO app.quote_acceptance (id, tenant_id, job_id, document_id, document_version, document_hash,
        accepted_total_pence, currency, acceptance_kind, actor_membership_id, stated_customer_name, stated_method, accepted_at)
      VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 1, repeat('0', 64), 100, 'GBP', 'builder_attestation', $3,
        'Customer', 'verbal', now() - interval '3 days 2 hours')`, [PRACTICE_TENANT, A1, MEMBER]);
    await client.query(`INSERT INTO control_plane.identity_practice_credential
        (token_digest, parent_session_id, identity_tenant_id, membership_id, owner_digest) VALUES ($1, gen_random_uuid(), $2, $3, $4)`,
      ["c".repeat(64), PILOT_FIRM_A, MEMBER, FIRM_A]);
    await client.query("COMMIT");

    await t.test("catalog: insert-only table, forced RLS with the firm lock, runtime reaches only its door", async () => {
      const table = (await client.query(`SELECT relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
        FROM pg_class WHERE oid = 'app.v2_pilot_event'::regclass`)).rows[0];
      assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true, owner: "jobguard_migration" });
      const policies = (await client.query(`SELECT polname, polpermissive FROM pg_policy
        WHERE polrelid = 'app.v2_pilot_event'::regclass ORDER BY polname`)).rows;
      assert.deepEqual(policies.map(p => [p.polname, p.polpermissive]),
        [["v2_pilot_event_operator", true], ["v2_pilot_event_runtime", true], ["v2_practice_firm", false]]);
      // No free text: every text column is a checked key, a fixed word or a hash.
      const columns = (await client.query(`SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'app' AND table_name = 'v2_pilot_event' ORDER BY ordinal_position`)).rows;
      assert.deepEqual(columns.map(c => `${c.column_name}:${c.data_type}`), ["tenant_id:uuid", "id:uuid", "firm_key:text",
        "event:text", "recorded_by:text", "actor_membership_id:uuid", "job_id:uuid", "session_ref:text",
        "days_since_first_acceptance:integer", "draft_revision:integer", "at:timestamp with time zone"]);
      for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1, 'app.v2_pilot_event', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS p",
          [role])).rows[0].p, false, role);
      }
      const routines = (await client.query(`SELECT p.oid::regprocedure::text AS name, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
          has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime
        FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE 'v2_pilot_%'
          AND p.proname IN ('v2_pilot_record_event', 'v2_pilot_event_write', 'v2_pilot_event_job_owned', 'v2_pilot_event_same_firm',
            'v2_pilot_event_immutable', 'v2_pilot_mark_abandoned_quotes', 'v2_pilot_record_assist') ORDER BY 1`)).rows;
      assert.equal(routines.length, 7);
      for (const routine of routines) {
        assert.equal(routine.owner, "jobguard_migration", routine.name);
        assert.equal(routine.runtime, routine.name.startsWith("app.v2_pilot_record_event("), routine.name);
      }
    });

    await t.test("runtime can't write, read or widen the table; its door refuses anything but the three events", async () => {
      for (const sql of [
        `INSERT INTO app.v2_pilot_event (tenant_id, firm_key, event, recorded_by, actor_membership_id, job_id, session_ref)
          VALUES ('${PRACTICE_TENANT}', 'practice:${FIRM_A}', 'job_started', 'builder', '${MEMBER}', '${A1}', '${session(1)}')`,
        "SELECT * FROM app.v2_pilot_event",
        "ALTER TABLE app.v2_pilot_event ADD COLUMN note text",
        `SELECT app.v2_pilot_event_write('${PRACTICE_TENANT}', 'practice:${FIRM_A}', '${MEMBER}', 'job_started', 'builder', '${A1}', '${session(1)}', NULL)`,
        "SELECT app.v2_pilot_mark_abandoned_quotes()",
      ]) {
        await assert.rejects(as("jobguard_runtime", sql), error => error.code === "42501", sql);
      }
      for (const [kind, jobId, ref] of [["second_job_started", A1, session(1)], ["quote_abandoned", A1, session(1)],
        ["job_started", null, session(1)], ["job_started", A1, "not a hash"], ["job_started", A1, null]]) {
        await assert.rejects(as("jobguard_runtime", "SELECT app.v2_pilot_record_event($1, $2, $3)", [kind, jobId, ref]),
          error => error.code === "22023" && /V2_PILOT_EVENT_INVALID/u.test(error.message), String(kind));
      }
      // A valid event with no bound request names no firm: refused or nothing added, never a row.
      await as("jobguard_runtime", "SELECT app.v2_pilot_record_event('job_started', $1, $2)", [A1, session(1)])
        .then(rows => assert.equal(rows[0].v2_pilot_record_event, false), error => assert.equal(error.code, "42501"));
      assert.equal(await count(), 0);
    });

    await t.test("a firm's start counts once; another firm's job is never counted or revealed", async () => {
      assert.equal(await write(FIRM_A, "job_started", A1, session(1)), true);
      assert.equal(await write(FIRM_A, "job_started", A1, session(1)), false, "a retry adds nothing");
      assert.equal(await write(FIRM_A, "job_started", A1, session(2)), false, "a start is once per job");
      // Two-firm attempts: A naming B's job, and B naming A's job, both answer exactly as a repeat and add nothing.
      assert.equal(await write(FIRM_A, "job_started", B1, session(1)), false);
      assert.equal(await write(FIRM_B, "job_started", A1, session(3)), false);
      assert.equal(await write(FIRM_A, "job_started", job(999), session(1)), false, "an unknown job");
      assert.equal(await count(), 1);
      // The table itself refuses a row naming another firm's job, even from the owning role.
      await assert.rejects(as("jobguard_migration", `INSERT INTO app.v2_pilot_event (tenant_id, firm_key, event, recorded_by,
          actor_membership_id, job_id, session_ref) VALUES ($1, $2, 'job_started', 'builder', $3, $4, $5)`,
      [PRACTICE_TENANT, `practice:${FIRM_A}`, MEMBER, B1, session(1)]), /V2_PILOT_EVENT_OTHER_FIRM/u);
      assert.equal(await write(FIRM_B, "job_started", B1, session(4)), true);
      assert.equal(await count("firm_key = $1", [`practice:${FIRM_B}`]), 1);
    });

    await t.test("a reopen is a later session only, once per session; the second job carries the days since acceptance", async () => {
      assert.equal(await write(FIRM_A, "job_opened", A1, session(1)), false, "the starting session is not a reopen");
      assert.equal(await write(FIRM_A, "job_opened", A1, session(2)), true);
      assert.equal(await write(FIRM_A, "job_opened", A1, session(2)), false, "once per session");
      assert.equal(await write(FIRM_B, "job_opened", A1, session(5)), false, "another firm never reopens it");
      assert.equal(await write(FIRM_A, "job_opened", A2, session(2)), false, "a job with no counted start");
      assert.equal(await write(FIRM_A, "job_started", A2, session(2)), true);
      const second = (await client.query(`SELECT job_id, days_since_first_acceptance AS days, session_ref FROM app.v2_pilot_event
        WHERE event = 'second_job_started'`)).rows;
      assert.deepEqual(second, [{ job_id: A2, days: 3, session_ref: session(2) }]);
      assert.equal(await write(FIRM_A, "job_started", A3, session(2)), true);
      assert.equal(await count("event = 'second_job_started'"), 1, "a third job is not a second");
      // B's second job: its first was never accepted, so no figure.
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`INSERT INTO app.job (id, tenant_id, title, practice_session_digest, practice_scenario)
        VALUES ($1, $2, 'Pilot job', $3, 'capture')`, [job(12), PRACTICE_TENANT, FIRM_B]);
      await client.query("COMMIT");
      assert.equal(await write(FIRM_B, "job_started", job(12), session(4)), true);
      assert.equal((await client.query(`SELECT days_since_first_acceptance AS days FROM app.v2_pilot_event
        WHERE event = 'second_job_started' AND firm_key = $1`, [`practice:${FIRM_B}`])).rows[0].days, null);
    });

    await t.test("help: the builder's tap and the operator's note each count once per session", async () => {
      assert.equal(await write(FIRM_A, "help_needed", null, session(2)), true);
      assert.equal(await write(FIRM_A, "help_needed", A1, session(2)), false, "once per session");
      assert.equal(await write(FIRM_A, "job_opened", A1, session(6)), true, "an unaided reopen");
      // The operator's note goes on A's latest session (6).
      assert.equal(await recordAssist(operator, PILOT_FIRM_A), true);
      assert.equal(await recordAssist(operator, PILOT_FIRM_A), false);
      assert.equal(await recordAssist(operator, "4a000000-0000-4000-8000-0000000000ff"), false, "a firm with no session");
      assert.deepEqual((await client.query(`SELECT recorded_by, session_ref, actor_membership_id FROM app.v2_pilot_event
        WHERE event = 'help_needed' ORDER BY at`)).rows, [
        { recorded_by: "builder", session_ref: session(2), actor_membership_id: MEMBER },
        { recorded_by: "operator", session_ref: session(6), actor_membership_id: null },
      ]);
      assert.equal(await write(FIRM_A, "job_opened", A2, session(7)), true, "an unaided reopen in another session");
    });

    await t.test("the nightly count marks a draft left 7 days once per draft revision; a re-run adds nothing", async () => {
      const draft = async (jobId, revision, age) => {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.proposal_review (id, tenant_id, job_id, proposal_id, revision, state, updated_at)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3, 'reviewing', now() - $4::interval)
          ON CONFLICT (tenant_id, job_id, id) DO NOTHING`, [PRACTICE_TENANT, jobId, revision, age]);
        await client.query("COMMIT");
      };
      await draft(A3, 2, "8 days");
      await draft(B1, 1, "2 days");
      // Outside the nightly count's own transaction, its two read policies show the operator role nothing.
      assert.deepEqual(await as("jobguard_migration", "SELECT (SELECT count(*) FROM app.job)::int AS jobs, (SELECT count(*) FROM app.proposal_review)::int AS drafts"),
        [{ jobs: 0, drafts: 0 }]);
      await assert.rejects(as("jobguard_runtime", "SELECT set_config('app.v2_pilot_nightly', pg_current_xact_id()::text, true), app.v2_pilot_nightly_open()"),
        error => error.code === "42501", "runtime can't ask the nightly question");
      assert.equal(await markAbandonedQuotes(operator), 1);
      assert.equal(await markAbandonedQuotes(operator), 0, "a re-run adds nothing");
      // The same job saved again (a new revision) and left again counts again.
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.proposal_review SET revision = 3 WHERE tenant_id = $1 AND job_id = $2", [PRACTICE_TENANT, A3]);
      await client.query("COMMIT");
      assert.equal(await markAbandonedQuotes(operator), 1);
      assert.deepEqual((await client.query(`SELECT job_id, draft_revision, recorded_by FROM app.v2_pilot_event
        WHERE event = 'quote_abandoned' ORDER BY draft_revision`)).rows,
      [{ job_id: A3, draft_revision: 2, recorded_by: "nightly" }, { job_id: A3, draft_revision: 3, recorded_by: "nightly" }]);
    });

    await t.test("the operator's report counts per firm", async () => {
      const report = await pilotReport(operator);
      assert.deepEqual(report, [
        { firm: PILOT_FIRM_A, started: 3, reopenedUnaided: 1, secondJob: true, daysToSecondJob: 3, neededHelp: 2, quotesAbandoned: 2 },
        { firm: FIRM_B.slice(0, 8), started: 2, reopenedUnaided: 0, secondJob: true, daysToSecondJob: null, neededHelp: 0, quotesAbandoned: 0 },
      ]);
      const text = formatReport(report);
      assert.match(text, /Firm 4a000000-0000-4000-8000-0000000000a1: 3 started 1 reopened unaided came back for job two \(3 days after the first acceptance\)/u);
      assert.match(text, /All 2 firms: 2 started, 1 reopened unaided, 2 came back for job two, 1 needed help\./u);
    });

    // Outside review P2: two first jobs started at once could each count only their own start, so neither saw two and
    // the firm's second job was never counted. Starts for one firm now take turns.
    await t.test("two starts at the same moment: the firm's second job is still counted", async () => {
      const FIRM_C = "c".repeat(64), C1 = job(31), C2 = job(32);
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      for (const id of [C1, C2]) await client.query(`INSERT INTO app.job (id, tenant_id, title, practice_session_digest, practice_scenario)
        VALUES ($1, $2, 'Pilot job', $3, 'capture')`, [id, PRACTICE_TENANT, FIRM_C]);
      await client.query("COMMIT");
      const open = async (connection, jobId) => {
        await connection.query("BEGIN");
        await connection.query(`INSERT INTO control_plane.request_binding
            (environment_id, transaction_id, credential_kind, session_ref, tenant_id, actor_id, expires_at)
          SELECT extract(epoch FROM pg_postmaster_start_time())::text || ':' || d.oid::text, pg_current_xact_id(), 'practice',
            $1, $2, $3, clock_timestamp() + interval '1 minute'
          FROM pg_database d WHERE d.datname = current_database()`, ["d".repeat(64), PRACTICE_TENANT, MEMBER]);
        await connection.query("SET LOCAL ROLE jobguard_migration");
        return connection.query("SELECT app.v2_pilot_event_write($1,$2,$3,'job_started','builder',$4,$5,NULL) AS added",
          [PRACTICE_TENANT, `practice:${FIRM_C}`, MEMBER, jobId, session(7)]);
      };
      let settled = false, waited;
      try {
        await open(client, C1);
        // The second start waits for the first to commit instead of counting alone.
        const second = open(operator, C2).then(result => { settled = true; return result; });
        await new Promise(resolve => setTimeout(resolve, 500));
        waited = !settled;
        await client.query("COMMIT");
        assert.equal((await second).rows[0].added, true);
        await operator.query("COMMIT");
      } finally {
        // A failure here must not leave either connection in a transaction for the tests after it.
        await client.query("ROLLBACK").catch(() => {});
        await operator.query("ROLLBACK").catch(() => {});
      }
      assert.deepEqual((await client.query(`SELECT job_id FROM app.v2_pilot_event WHERE event = 'second_job_started' AND firm_key = $1`,
        [`practice:${FIRM_C}`])).rows, [{ job_id: C2 }], "the firm's second job is counted");
      assert.equal(waited, true, "the second start waited for the first");
    });

    await t.test("insert-only: update, delete and truncate are refused, the owner included", async () => {
      for (const sql of ["UPDATE app.v2_pilot_event SET event = 'job_started'", "DELETE FROM app.v2_pilot_event",
        "TRUNCATE app.v2_pilot_event"]) {
        await assert.rejects(client.query(sql), /V2_PILOT_EVENT_IMMUTABLE/u, sql);
        await assert.rejects(as("jobguard_migration", sql), /V2_PILOT_EVENT_IMMUTABLE/u, sql);
      }
    });

    await t.test("off the pilot (a rehearsal marker) every writer returns at once and adds nothing", async () => {
      const before = await count();
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
        await client.query("UPDATE app.v2_deployment SET mode = 'rehearsal'");
        await client.query("SET LOCAL ROLE jobguard_migration");
        const one = sql => client.query(sql).then(r => Object.values(r.rows[0])[0]);
        assert.equal(await one(`SELECT app.v2_pilot_event_write('${PRACTICE_TENANT}', 'practice:${FIRM_A}', '${MEMBER}', 'job_started',
          'builder', '${job(4)}', '${session(8)}', NULL)`), false);
        assert.equal(await one("SELECT app.v2_pilot_mark_abandoned_quotes()"), 0);
        assert.equal(await one(`SELECT app.v2_pilot_record_assist('${PILOT_FIRM_A}')`), false);
        await client.query("SET LOCAL ROLE jobguard_runtime");
        // Off the pilot the door answers before checking anything, even a malformed request.
        assert.equal(await one("SELECT app.v2_pilot_record_event('nonsense', NULL, NULL)"), false);
        await client.query("RESET ROLE");
        assert.equal((await client.query("SELECT count(*)::int AS n FROM app.v2_pilot_event")).rows[0].n, before);
      } finally { await client.query("ROLLBACK"); }
      assert.equal(await deploymentMode(client), "pilot");
    });

    await t.test("upgrade: 2350 runs again over itself and keeps every row, grant and policy", async () => {
      const shape = async () => ({
        rows: await count(),
        policies: (await client.query("SELECT polname FROM pg_policy WHERE polrelid = 'app.v2_pilot_event'::regclass ORDER BY 1")).rows,
        triggers: (await client.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'app.v2_pilot_event'::regclass AND NOT tgisinternal ORDER BY 1")).rows,
        runtime: (await client.query("SELECT has_function_privilege('jobguard_runtime', 'app.v2_pilot_record_event(text,uuid,text)', 'EXECUTE') AS ok")).rows[0].ok,
      });
      const before = await shape();
      await client.query(await migration("2350_v2_pilot_event"));
      assert.deepEqual(await shape(), before);
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    for (const held of [client, operator]) {
      if (held) { await held.query("ROLLBACK").catch(() => undefined); held.release(); }
    }
    await endPools(admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});
