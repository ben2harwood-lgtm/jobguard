// H2: a backup of the V2 database restores with its firm locks, money, and replay guards intact.
//
// Runs against the live local stack AFTER the seed suite (CI: the v2-seed job, push to v2/main or the full-ci
// label only), so the database already holds two firms' jobs through quote, acceptance, deposit draft, final
// account, lock and Final Check. This file adds one fresh draft per firm and one recorded quote command, then:
//   1. takes pg_dump -Fc of jobguard_v2_local and the role set (pg_dumpall --roles-only) from ONE exported snapshot,
//   2. restores both into a brand-new PostgreSQL server on a spare port (same database name: V2 gates check it),
//   3. proves the restored copy matches: catalog diff empty (policies, FORCE RLS, grants, definer owners and code),
//      every table's rows and every sequence equal, pence totals per job equal, firm B still sees nothing of firm A
//      on read and write (and A nothing of B), and a replayed command writes nothing.
// Test and tooling only. The runbook is /mnt/project-files/jobguard-v2/hardening/backup-restore-runbook.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { createWorkspaceApplication } from "../../apps/api/dist/workspace/index.js";
import { DEMO_TENANT_ID, authenticatePracticeSession, withTenant } from "../../packages/db/dist/index.js";
import { embeddedSystemId, verifyDatabaseTarget } from "./local-targets.mjs";
import { database, host, migrationUrl, validateSettings } from "./settings.mjs";
import { PG_TOOLS, SEED_BOOTSTRAP_CAPTURE_ID, pg16Tool, postgresMajor, unexpectedOrphanKeys } from "./backup-restore-checks.mjs";

const { settings } = validateSettings({});
const origin = settings.AUTH_ALLOWED_ORIGIN;
const embedded = (process.env.JOBGUARD_V2_BACKEND ?? "docker") === "embedded";
const admin = new Pool({ connectionString: migrationUrl, max: 2 });
const runtime = new Pool({ connectionString: settings.DATABASE_URL, max: 2 });
const adminUrl = new URL(migrationUrl);

// System schemas are PostgreSQL's own; everything else (app, identity, control_plane, connector, graphile, ...) is ours.
const OURS = `n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND n.nspname NOT LIKE 'pg_temp%'
  AND n.nspname NOT LIKE 'pg_toast_temp%'`;
// A NULL ACL means the owner's defaults; pg_dump leaves an ACL equal to those defaults out, so compare through acldefault.
const sortedAcl = (column, kind, owner) => `(SELECT array_agg(a::text ORDER BY a::text) FROM unnest(${kind
  ? `coalesce(${column}, acldefault(${kind}, ${owner}))` : column}) a)`;
const quoteName = name => `"${name.replaceAll('"', '""')}"`;

// Each entry is one catalog fact list; the restored server must give the same rows, in the same order.
const CATALOG = {
  schemas: `SELECT n.nspname, n.nspowner::regrole::text AS owner, ${sortedAcl("n.nspacl", "'n'", "n.nspowner")} AS acl
    FROM pg_namespace n WHERE ${OURS} ORDER BY 1`,
  relations: `SELECT n.nspname, c.relname, c.relkind, c.relowner::regrole::text AS owner,
      c.relrowsecurity, c.relforcerowsecurity, ${sortedAcl("c.relacl", "CASE c.relkind WHEN 'S' THEN 's'::\"char\" ELSE 'r'::\"char\" END", "c.relowner")} AS acl, c.reloptions
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE ${OURS} AND c.relkind IN ('r','p','v','m','S','f') ORDER BY 1,2`,
  columnGrants: `SELECT n.nspname, c.relname, a.attname, ${sortedAcl("a.attacl")} AS acl
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE ${OURS} AND a.attacl IS NOT NULL AND NOT a.attisdropped ORDER BY 1,2,3`,
  policies: `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
    FROM pg_policies ORDER BY 1,2,3`,
  routines: `SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prokind,
      p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig, ${sortedAcl("p.proacl", "'f'", "p.proowner")} AS acl,
      p.provolatile, p.proleakproof, p.proisstrict, md5(p.prosrc) AS source, pg_get_function_result(p.oid) AS result
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE ${OURS} ORDER BY 1,2,3`,
  triggers: `SELECT t.tgrelid::regclass::text AS relation, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) AS def
    FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1,2`,
  eventTriggers: `SELECT evtname, evtevent, evtowner::regrole::text AS owner, evtfoid::regproc::text AS fn, evtenabled,
    evttags FROM pg_event_trigger ORDER BY 1`,
  constraints: `SELECT conrelid::regclass::text AS relation, conname, contype, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace IN (SELECT n.oid FROM pg_namespace n WHERE ${OURS}) ORDER BY 1,2`,
  indexes: `SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
    WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2,3`,
  views: `SELECT n.nspname, c.relname, pg_get_viewdef(c.oid) AS def FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${OURS} AND c.relkind IN ('v','m') ORDER BY 1,2`,
  defaultGrants: `SELECT defaclrole::regrole::text AS role, defaclnamespace::regnamespace::text AS schema, defaclobjtype,
    ${sortedAcl("defaclacl")} AS acl FROM pg_default_acl ORDER BY 1,2,3`,
  // No owner: pg_dump does not record an extension's owner, so pg_restore makes the restoring superuser own it (runbook).
  extensions: `SELECT extname, extversion FROM pg_extension ORDER BY 1`,
  types: `SELECT n.nspname, t.typname, t.typtype, t.typowner::regrole::text AS owner, ${sortedAcl("t.typacl", "'T'", "t.typowner")} AS acl
    FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE ${OURS} AND t.typtype IN ('e','d','c','r') AND (t.typrelid=0 OR
      (SELECT relkind FROM pg_class WHERE oid=t.typrelid)='c') ORDER BY 1,2`,
  enumLabels: `SELECT t.typnamespace::regnamespace::text AS schema, t.typname, e.enumsortorder, e.enumlabel
    FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid ORDER BY 1,2,3`,
  roles: `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls,
    rolconnlimit, rolconfig FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1`,
  memberships: `SELECT m.roleid::regrole::text AS role, m.member::regrole::text AS member, m.admin_option,
    m.inherit_option, m.set_option FROM pg_auth_members m
    WHERE m.roleid::regrole::text NOT LIKE 'pg\\_%' ORDER BY 1,2`,
  database: `SELECT datname, datdba::regrole::text AS owner, pg_encoding_to_char(encoding) AS encoding,
    ${sortedAcl("datacl", "'d'", "datdba")} AS acl FROM pg_database WHERE datname=current_database()`,
  databaseSettings: `SELECT setrole::regrole::text AS role, setconfig FROM pg_db_role_setting
    WHERE setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY 1`,
};

// PostgreSQL stores an expression as a parsed tree and prints it back on demand, so a definition that went through
// pg_dump's text and was parsed again can print differently (flattened ANDs, re-cast ARRAY literals) yet mean the same.
// A definition that differs is therefore parsed once more on the restored server, in a transaction that is rolled
// back, and must then print exactly as the restored one does. A real change (another role, column or condition) stays.
const REPARSE = {
  policies: row => [`CREATE POLICY h2_reparse ON ${quoteName(row.schemaname)}.${quoteName(row.tablename)} AS ${row.permissive}
    FOR ${row.cmd} TO ${row.roles.map(role => role === "public" ? "public" : quoteName(role)).join(", ")}
    ${row.qual === null ? "" : `USING (${row.qual})`} ${row.with_check === null ? "" : `WITH CHECK (${row.with_check})`}`,
  `SELECT schemaname, tablename, $1::text AS policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
    FROM pg_policies WHERE policyname='h2_reparse'`, [row.policyname]],
  constraints: row => [`ALTER TABLE ${row.relation} ADD CONSTRAINT h2_reparse ${row.def}${row.contype === "c" || row.contype === "f" ? " NOT VALID" : ""}`,
    `SELECT conrelid::regclass::text AS relation, $1::text AS conname, contype,
      regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') AS def FROM pg_constraint WHERE conname='h2_reparse'`, [row.conname]],
  indexes: row => [row.indexdef.replace(` INDEX ${row.indexname} ON `, " INDEX h2_reparse ON "),
    `SELECT schemaname, tablename, $1::text AS indexname, replace(indexdef, ' INDEX h2_reparse ON ', ' INDEX ' || $1 || ' ON ')
      AS indexdef FROM pg_indexes WHERE indexname='h2_reparse'`, [row.indexname]],
  triggers: row => [row.def.replace(` TRIGGER ${row.tgname} `, " TRIGGER h2_reparse "),
    `SELECT tgrelid::regclass::text AS relation, $1::text AS tgname, $2::"char" AS tgenabled,
      replace(pg_get_triggerdef(oid), ' TRIGGER h2_reparse ', ' TRIGGER ' || $1 || ' ') AS def
      FROM pg_trigger WHERE tgname='h2_reparse'`, [row.tgname, row.tgenabled]],
  views: row => [`CREATE VIEW ${quoteName(row.nspname)}.h2_reparse AS ${row.def}`,
    `SELECT $1::text AS nspname, $2::text AS relname, pg_get_viewdef(oid) AS def FROM pg_class WHERE relname='h2_reparse'`,
    [row.nspname, row.relname]],
};

async function reparsed(pool, section, row) {
  const [create, read, values] = REPARSE[section](row);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(create);
    const { rows } = await client.query(read, values);
    return rows[0];
  } catch (error) {
    return { reparseFailed: error.message };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

async function catalogOf(client) {
  const facts = {};
  for (const [name, sql] of Object.entries(CATALOG)) facts[name] = (await client.query(sql)).rows;
  return facts;
}

// Every user table: row count and a content hash of its rows in a stable order. Every sequence: its position.
async function dataOf(client) {
  const { rows: tables } = await client.query(`SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${OURS} AND c.relkind IN ('r','p')
    AND NOT c.relispartition ORDER BY 1`);
  const rows = {};
  for (const { name } of tables) {
    const { rows: [row] } = await client.query(`SELECT count(*)::int AS n,
      md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS hash FROM ${name} t`);
    rows[name] = row;
  }
  const { rows: sequences } = await client.query(`SELECT format('%I.%I', schemaname, sequencename) AS name,
    last_value::text FROM pg_sequences ORDER BY 1`);
  return { rows, sequences: Object.fromEntries(sequences.map(({ name, last_value }) => [name, last_value])) };
}

// Sequences are not transactional: pg_dump reads each one's position while it runs, not as of the snapshot, so a
// counter the running worker moves meanwhile (graphile_worker's jobs, tasks and the seed's enqueue log, from its
// per-minute cron and queued effects) can legitimately come back anywhere between its value just before and just after
// the dump (#1633 at 0396d67e7: 1518 restored, 1611 read after). Only these, by schema, get that range; every other
// sequence must come back exactly. Rows still come from the one snapshot, so the queue's rows are compared exactly.
const MOVING_SEQUENCE_SCHEMA = "graphile_worker";
const moving = name => name.startsWith(MOVING_SEQUENCE_SCHEMA + ".");
// Every sequence that owns a column must sit at or above the largest value in that column, or the restored copy would
// hand out an id it already holds (a second queue job with a live job's id).
async function sequencesBehindTheirColumns(client) {
  const { rows: owned } = await client.query(`SELECT sn.nspname AS seq_schema, s.relname AS seq_name, tn.nspname AS table_schema,
    t.relname AS table_name, a.attname AS column_name
    FROM pg_depend d JOIN pg_class s ON s.oid=d.objid AND s.relkind='S' JOIN pg_namespace sn ON sn.oid=s.relnamespace
    JOIN pg_class t ON t.oid=d.refobjid JOIN pg_namespace tn ON tn.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
    WHERE d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i') ORDER BY 1, 2`);
  const behind = [];
  for (const { seq_schema, seq_name, table_schema, table_name, column_name } of owned) {
    const sequence = `${quoteName(seq_schema)}.${quoteName(seq_name)}`, table = `${quoteName(table_schema)}.${quoteName(table_name)}`;
    const { rows: [row] } = await client.query(`SELECT (SELECT max(${quoteName(column_name)})::numeric FROM ${table}) AS top,
      (SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM ${sequence})::numeric AS at`);
    if (row.top !== null && BigInt(row.at) < BigInt(row.top)) behind.push(`${sequence} at ${row.at} < ${table}.${column_name} max ${row.top}`);
  }
  return behind;
}

// Pence per job: every *_pence column of every table keyed by job_id, summed per job. The same money must come back.
async function penceByJob(client) {
  const { rows: columns } = await client.query(`SELECT format('%I.%I', c.table_schema, c.table_name) AS name,
    array_agg(c.column_name::text ORDER BY c.column_name::text) AS pence
    FROM information_schema.columns c
    WHERE c.column_name LIKE '%\\_pence' AND c.data_type IN ('bigint','integer','numeric','smallint')
      AND EXISTS (SELECT 1 FROM information_schema.columns j WHERE j.table_schema=c.table_schema
        AND j.table_name=c.table_name AND j.column_name='job_id')
      AND EXISTS (SELECT 1 FROM information_schema.tables t WHERE t.table_schema=c.table_schema
        AND t.table_name=c.table_name AND t.table_type='BASE TABLE')
    GROUP BY 1 ORDER BY 1`);
  const totals = {};
  for (const { name, pence } of columns) {
    const sums = pence.map(column => `coalesce(sum(${quoteName(column)}),0)::text AS ${quoteName(column)}`);
    const { rows } = await client.query(`SELECT job_id::text AS job, ${sums.join(", ")} FROM ${name} GROUP BY 1 ORDER BY 1`);
    for (const { job, ...sum } of rows) {
      for (const [column, value] of Object.entries(sum)) (totals[job] ??= {})[`${name}.${column}`] = value;
    }
  }
  return totals;
}

// Rows that break a validated foreign key. Only writes made with session_replication_role = replica can make them (no
// product code does; the seed suite's fixture surgery does, 27 times), and pg_restore re-checks every key after loading
// the data, so one such row makes a plain restore refuse the whole backup. Found here, before the dump. On this
// synthetic stack those keys are held out of the restore and added back NOT VALID with the same definition (below);
// the runbook says a real backup with any such row is stopped and fixed first.
async function brokenForeignKeys(client) {
  const { rows: keys } = await client.query(`SELECT conname, conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
      pg_get_constraintdef(oid) AS def, connamespace::regnamespace::text AS schema,
      (SELECT relname::text FROM pg_class WHERE oid=conrelid) AS "table",
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(conkey) WITH ORDINALITY k(n,i)
        JOIN pg_attribute a ON a.attrelid=conrelid AND a.attnum=k.n) AS columns,
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(confkey) WITH ORDINALITY k(n,i)
        JOIN pg_attribute a ON a.attrelid=confrelid AND a.attnum=k.n) AS parents
    FROM pg_constraint WHERE contype='f' AND convalidated ORDER BY 2,1`);
  const broken = [];
  for (const key of keys) {
    const id = column => quoteName(column);
    const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM ${key.child} c
      WHERE ${key.columns.map(column => `c.${id(column)} IS NOT NULL`).join(" AND ")}
      AND NOT EXISTS (SELECT 1 FROM ${key.parent} p WHERE ${key.columns.map((column, i) => `p.${id(key.parents[i])}=c.${id(column)}`).join(" AND ")})`);
    if (n) broken.push({ ...key, rows: n });
  }
  return { checked: keys.length, broken };
}

async function request(path, { body, cookies, csrf } = {}) {
  return fetch(origin + path, {
    headers: { origin, "content-type": "application/json", ...(cookies && { cookie: cookies }),
      ...(csrf && { "x-csrf-token": csrf }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

async function json(response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, body.code ?? response.statusText);
  return body;
}

// One fresh practice session per firm. The seed suite ran just before, so a sign-in code may still be rate limited
// (1 per email per minute, 10 per 10 minutes): wait it out rather than fail.
async function practiceSession(localPart) {
  const input = { email: `${localPart}@jobguard-v2.invalid`, purpose: "signin" };
  let asked;
  for (let attempt = 0; ; attempt++) {
    asked = await request("/api/auth/request", { body: { version: "identity-request.v1", ...input } });
    if (asked.status !== 429 || attempt === 11) break;
    await asked.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 61_000));
  }
  const { fixtureCode } = await json(asked);
  const verified = await request("/api/auth/verify", { body: { version: "identity-verify.v1", ...input, code: fixtureCode } });
  const { csrfToken } = await json(verified);
  const signedIn = verified.headers.getSetCookie()[0].split(";", 1)[0];
  const practice = await request("/api/auth/practice", { cookies: signedIn, csrf: csrfToken,
    body: { version: "linked-practice-company.v1", action: "enter" } });
  await json(practice);
  const cookie = practice.headers.getSetCookie().find(value => value.startsWith("jg_session="));
  return cookie.split(";", 1)[0].slice("jg_session=".length);
}

// A small typed draft for one firm, built through the product's own commands (as the seed suite's draftForPlan does).
async function draftFor(sessionId, title) {
  const { capture } = createWorkspaceApplication({ pool: runtime, sessionId });
  const saved = await capture.create({
    contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
    fixtureId: "v2-c2-draft-editing",
    source: { kind: "text", text: [`JOB: ${title}`, "ITEM: Tile the kitchen | QTY: 1 | UNIT: item | RATE: £95.00"].join("\n") },
  });
  const review = await capture.save(saved.jobId, {
    contractVersion: "proposal_review_command_v1", expectedRevision: 0,
    review: {
      version: "proposal_review_v1", jobId: saved.jobId, proposalId: saved.proposalId, reviewId: saved.reviewId, revision: 0,
      questions: saved.proposal.questions.map(({ question }) => ({ id: randomUUID(), question: question.value, blocking: true,
        disposition: "answered", answer: "The fictional builder will clear the work area." })),
      lines: saved.proposal.lines.map(line => ({
        id: line.id, scopeItemId: line.scopeItemId, origin: "proposal", description: line.description.value, room: "Kitchen",
        category: "Tiling", quantity: line.quantity.value, unit: line.unit.value, unitPricePence: line.unitPricePence.value,
        disposition: "accepted", dismissalReason: null, parentScopeItemIds: [], sourceExcerpt: line.sourceExcerpt,
      })),
    },
  });
  await capture.confirm(saved.jobId, { contractVersion: "proposal_review_confirm_v1", commandId: randomUUID(),
    expectedRevision: review.review.revision });
  return saved.jobId;
}

async function visibleJobs(pool, sessionId) {
  const { context } = await authenticatePracticeSession(pool, sessionId);
  return withTenant(pool, context, async db =>
    (await db.$client.query("SELECT id::text FROM app.job ORDER BY id")).rows.map(row => row.id));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, host, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(command, args, label) {
  const started = performance.now();
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  assert.equal(result.status, 0, `${label} failed:\n${result.stderr}`);
  return { stdout: result.stdout, seconds: (performance.now() - started) / 1000 };
}

const withPort = (url, port, db = database) => Object.assign(new URL(url), { port: String(port), pathname: `/${db}` }).href;
const work = mkdtempSync(join(tmpdir(), "jobguard-v2-backup-"));
const timings = {};
let syntheticSeed = false;
let firmA, firmB, jobA, jobB, replayCommand, firstAdd, original;
let restored, restoredAdmin, restoredRuntime;

before(async () => {
  await verifyDatabaseTarget(admin, embedded ? embeddedSystemId() : process.env.JOBGUARD_V2_TEST_SYSTEM_ID, embedded);
  process.env.JOBGUARD_LOCAL_V2 = "1";
  // C4 (#1407 P3): a local run never makes a paid AI call, whatever the shell has set; CI already clears the environment.
  process.env.JOBGUARD_SQ_XCHK = "off";
  delete process.env.JOBGUARD_SQ_XCHK_KEY;
  // C4 (#1407 P2): all three client tools are PostgreSQL 16, the embedded server's major (17+ write SET
  // transaction_timeout, which a 16 server refuses).
  for (const tool of PG_TOOLS) {
    const version = run(pg16Tool(tool), ["--version"], `${tool} --version`).stdout;
    assert.equal(postgresMajor(version), 16, `${tool} 16 is needed (install postgresql-client-16), found: ${version.trim()}`);
  }
  // C4 (#1407 P2): the seed marker is checked before this file writes anything, on the bootstrap capture seed.mjs makes,
  // so the drafts below can't satisfy it themselves.
  const { rows: [bootstrap] } = await admin.query(`SELECT EXISTS (SELECT 1 FROM app.job_record_proposal
    WHERE capture_id=$1 AND tenant_id=$2 AND model='fixture-capture-v1') AS present`, [SEED_BOOTSTRAP_CAPTURE_ID, DEMO_TENANT_ID]);
  const seededBootstrap = bootstrap.present;

  firmA = await practiceSession("builder");
  firmB = await practiceSession("second-builder");
  jobA = await draftFor(firmA, "Backup check for the first firm");
  jobB = await draftFor(firmB, "Backup check for the second firm");
  // The command a replay after restore repeats, with the same command id.
  replayCommand = { version: "v2-quote-add-line.v1", commandId: randomUUID(), description: "Skip or waste removal", promptId: "waste" };
  firstAdd = await createWorkspaceApplication({ pool: runtime, sessionId: firmA }).quoteLines.add(jobA, replayCommand);
  assert.equal(firstAdd.replayed, false);

  // One snapshot for the dump AND the original's facts, so a write landing meanwhile can't make a false difference.
  const snapshotClient = await admin.connect();
  try {
    await snapshotClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: [{ snapshot }] } = await snapshotClient.query("SELECT pg_export_snapshot() AS snapshot");
    const dump = join(work, "jobguard_v2_local.dump");
    const movingBefore = (await dataOf(admin)).sequences;
    timings.dumpSeconds = run(pg16Tool("pg_dump"), ["--format=custom", `--snapshot=${snapshot}`, `--file=${dump}`, `--dbname=${migrationUrl}`],
      "pg_dump").seconds;
    const movingAfter = (await dataOf(admin)).sequences;
    timings.dumpBytes = statSync(dump).size;
    const roles = run(pg16Tool("pg_dumpall"), ["--roles-only", `--dbname=${withPort(migrationUrl, adminUrl.port, "postgres")}`], "pg_dumpall");
    writeFileSync(join(work, "roles.sql"), roles.stdout);
    timings.rolesSeconds = roles.seconds;
    // The seed marker: the V2 database name, the bootstrap capture (checked before the drafts), and only fictional
    // sign-in addresses.
    const { rows: [marker] } = await snapshotClient.query(`SELECT current_database()='jobguard_v2_local' AS v2_database,
      NOT EXISTS (SELECT 1 FROM identity.user_email WHERE email NOT LIKE '%@jobguard-v2.invalid') AS fictional_people`);
    syntheticSeed = process.env.JOBGUARD_ENV === "synthetic_demo" && marker.v2_database && seededBootstrap && marker.fictional_people;
    original = { keys: await brokenForeignKeys(snapshotClient), catalog: await catalogOf(snapshotClient), data: await dataOf(snapshotClient), pence: await penceByJob(snapshotClient) };
    original.movingBefore = movingBefore; original.movingAfter = movingAfter;
  } finally {
    await snapshotClient.query("ROLLBACK").catch(() => {});
    snapshotClient.release();
  }
  original.jobsA = await visibleJobs(runtime, firmA);
  original.jobsB = await visibleJobs(runtime, firmB);
});

after(async () => {
  await Promise.allSettled([restoredAdmin?.end(), restoredRuntime?.end(), admin.end(), runtime.end()]);
  await restored?.stop().catch(() => {});
  rmSync(work, { recursive: true, force: true });
});

test("H2 the dump restores into a brand-new PostgreSQL server under the same database name", async t => {
  assert.ok(original.keys.checked > 100, "foreign keys were read");
  // Holding a broken key out is for the synthetic seed only (its fixtures write in replica mode on purpose), and only for
  // the keys its fixture surgery is known to break, by name (C4, #1407 P2). Anything else is a stop-and-investigate, and
  // every key must come back VALID.
  assert.ok(original.keys.broken.length === 0 || syntheticSeed,
    `rows break a foreign key outside the synthetic seed; stop and investigate: ${original.keys.broken.map(key => key.conname).join(", ")}`);
  assert.deepEqual(unexpectedOrphanKeys(original.keys.broken), [],
    "rows break a foreign key the seed fixtures are not known to break; stop and investigate");
  for (const key of original.keys.broken) {
    t.diagnostic(`H2 held foreign key (seed fixture surgery): ${key.child} ${key.conname}: ${key.rows} row(s)`);
  }
  const port = await freePort();
  restored = new EmbeddedPostgres({
    databaseDir: join(work, "restored"), port, user: adminUrl.username, password: decodeURIComponent(adminUrl.password),
    persistent: false, initdbFlags: ["--lc-messages=C", "--encoding=UTF8"],
    postgresFlags: ["-c", `listen_addresses=${host}`, "-c", "unix_socket_directories="],
    onLog: () => {},
  });
  let started = performance.now();
  await restored.initialise();
  await restored.start();
  timings.freshServerSeconds = (performance.now() - started) / 1000;

  // Roles first: the dump names owners and grantees but never creates roles. The bootstrap superuser already exists.
  // pg_dumpall's psql-only lines (\restrict and the like) are dropped; the rest is plain SQL.
  const roles = readFileSync(join(work, "roles.sql"), "utf8").split("\n")
    .filter(line => !line.startsWith("\\") && line !== `CREATE ROLE ${adminUrl.username};`).join("\n");
  started = performance.now();
  const bootstrap = new Pool({ connectionString: withPort(migrationUrl, port, "postgres"), max: 1 });
  try { await bootstrap.query(roles); } finally { await bootstrap.end(); }
  timings.rolesRestoreSeconds = (performance.now() - started) / 1000;

  // Every entry of the dump, less the held foreign keys, which go back NOT VALID once the data is in.
  const dump = join(work, "jobguard_v2_local.dump"), list = join(work, "restore.list");
  const held = original.keys.broken.map(key => `FK CONSTRAINT ${key.schema} ${key.table} ${key.conname} `);
  const entries = run(pg16Tool("pg_restore"), ["--list", "--create", dump], "pg_restore --list").stdout.split("\n");
  assert.equal(entries.filter(line => held.some(entry => line.includes(entry))).length, held.length, "each held key is one dump entry");
  writeFileSync(list, entries.filter(line => !held.some(entry => line.includes(entry))).join("\n"));
  timings.restoreSeconds = run(pg16Tool("pg_restore"), ["--create", "--exit-on-error", `--use-list=${list}`,
    `--dbname=${withPort(migrationUrl, port, "postgres")}`, dump], "pg_restore").seconds;

  restoredAdmin = new Pool({ connectionString: withPort(migrationUrl, port), max: 1 });
  for (const key of original.keys.broken) {
    await restoredAdmin.query(`ALTER TABLE ${key.child} ADD CONSTRAINT ${quoteName(key.conname)} ${key.def} NOT VALID`);
  }
  restoredRuntime = new Pool({ connectionString: withPort(settings.DATABASE_URL, port), max: 2 });
  assert.equal((await restoredAdmin.query("SELECT current_database() AS db")).rows[0].db, "jobguard_v2_local");
  const { rows: [who] } = await restoredRuntime.query(`SELECT current_user AS role, rolsuper, rolbypassrls
    FROM pg_roles WHERE rolname=current_user`);
  assert.deepEqual(who, { role: "jobguard_runtime", rolsuper: false, rolbypassrls: false },
    "the restored runtime login keeps its password and stays under RLS");
  t.diagnostic(`H2 timings ${JSON.stringify(timings)}`);
});

test("H2 the catalog diff is empty: firm-lock policies, FORCE RLS, grants and definer owners all match", async () => {
  assert.ok(restoredAdmin, "restore ran");
  const after = await catalogOf(restoredAdmin);
  const heldNames = new Set(original.keys.broken.map(key => `${key.child}:${key.conname}`));
  after.constraints = after.constraints.map(row => heldNames.has(`${row.relation}:${row.conname}`)
    ? { ...row, def: row.def.replace(/ NOT VALID$/u, "") } : row);
  const differences = {};
  for (const name of Object.keys(CATALOG)) {
    const was = new Set(original.catalog[name].map(row => JSON.stringify(row)));
    const now = new Set(after[name].map(row => JSON.stringify(row)));
    let lost = [...was].filter(row => !now.has(row));
    const gained = new Set([...now].filter(row => !was.has(row)));
    if (REPARSE[name]) {
      const unmatched = [];
      for (const row of lost) {
        const again = JSON.stringify(await reparsed(restoredAdmin, name, JSON.parse(row)));
        if (gained.has(again)) gained.delete(again); else unmatched.push(row);
      }
      lost = unmatched;
    }
    if (lost.length || gained.size) differences[name] = { lost, gained: [...gained] };
  }
  assert.deepEqual(differences, {}, "catalog facts that differ after restore");
  // Sanity: the facts compared are the real locks, not an empty list.
  assert.ok(original.catalog.policies.length > 100, "firm-lock policies were read");
  assert.ok(original.catalog.relations.some(row => row.relforcerowsecurity), "forced RLS tables were read");
  assert.ok(original.catalog.routines.some(row => row.prosecdef), "SECURITY DEFINER routines were read");
});

test("H2 every row, sequence and pence total per job comes back the same", async () => {
  assert.ok(restoredAdmin, "restore ran");
  const after = await dataOf(restoredAdmin);
  const differs = Object.keys({ ...original.data.rows, ...after.rows })
    .filter(name => JSON.stringify(original.data.rows[name]) !== JSON.stringify(after.rows[name]));
  assert.deepEqual(differs, [], "tables whose rows differ after restore");
  const exact = sequences => Object.fromEntries(Object.entries(sequences).filter(([name]) => !moving(name)));
  assert.deepEqual(exact(after.sequences), exact(original.data.sequences), "sequences other than the worker queue's");
  const movingNames = Object.keys({ ...original.data.sequences, ...after.sequences }).filter(moving);
  assert.ok(movingNames.length > 0, "the worker queue's sequences were found");
  for (const name of movingNames) {
    const [low, high, got] = [original.movingBefore[name], original.movingAfter[name], after.sequences[name]];
    assert.ok(name in after.sequences, `${name} came back`);
    if (low === null && high === null) { assert.equal(got, null, `${name} was never used, so it comes back unused`); continue; }
    assert.ok(got !== null && BigInt(got) >= BigInt(low ?? 0) && BigInt(got) <= BigInt(high),
      `${name} came back at ${got}, outside ${low} (before pg_dump) to ${high} (after)`);
  }
  assert.deepEqual(await sequencesBehindTheirColumns(restoredAdmin), [], "sequences that would hand out an id already used");
  assert.deepEqual(await penceByJob(restoredAdmin), original.pence);
  assert.ok(Object.keys(original.pence).length >= 2, "pence totals were read for the seeded jobs");
  assert.ok(original.data.rows["app.job"].n >= 2);
});

test("H2 after restore, firm B still sees and changes nothing of firm A's, and the other way round", async () => {
  assert.ok(restoredRuntime, "restore ran");
  const jobsA = await visibleJobs(restoredRuntime, firmA);
  const jobsB = await visibleJobs(restoredRuntime, firmB);
  assert.deepEqual(jobsA, original.jobsA, "firm A sees exactly what it saw before");
  assert.deepEqual(jobsB, original.jobsB, "firm B sees exactly what it saw before");
  assert.ok(jobsA.includes(jobA) && jobsB.includes(jobB));
  assert.deepEqual(jobsA.filter(id => jobsB.includes(id)), [], "no job is visible to both firms");

  const unchanged = await dataOf(restoredAdmin);
  // A plain write under B's lock touches none of A's rows (0 rows, or refused outright).
  for (const [session, others] of [[firmB, jobsA], [firmA, jobsB]]) {
    const { context } = await authenticatePracticeSession(restoredRuntime, session);
    const touched = await withTenant(restoredRuntime, context, async db =>
      (await db.$client.query("UPDATE app.job SET title=title||' (changed)' WHERE id = ANY($1::uuid[])", [others])).rowCount)
      .catch(error => { assert.equal(error.code, "42501", error.message); return 0; });
    assert.equal(touched, 0);
  }
  // And the product's own command refuses B adding a line to A's quote.
  await assert.rejects(createWorkspaceApplication({ pool: restoredRuntime, sessionId: firmB }).quoteLines.add(jobA,
    { ...replayCommand, commandId: randomUUID() }));
  const afterWrites = await dataOf(restoredAdmin);
  assert.deepEqual(afterWrites.rows["app.job"], unchanged.rows["app.job"]);
  assert.deepEqual(afterWrites.rows["app.scope_identity"], unchanged.rows["app.scope_identity"]);
});

test("H2 a command replayed after restore returns the first result and writes nothing", async () => {
  assert.ok(restoredRuntime, "restore ran");
  const before = await dataOf(restoredAdmin);
  const replay = await createWorkspaceApplication({ pool: restoredRuntime, sessionId: firmA }).quoteLines.add(jobA, replayCommand);
  assert.equal(replay.replayed, true);
  assert.deepEqual({ ...replay, replayed: false }, firstAdd);
  const after = await dataOf(restoredAdmin);
  // control_plane.request_binding records which signed-in session opened each database transaction, so it grows on
  // every authenticated read as well. It is the only table allowed to move; no business table may.
  const changed = Object.keys(after.rows).filter(name => name !== "control_plane.request_binding"
    && JSON.stringify(after.rows[name]) !== JSON.stringify(before.rows[name]));
  assert.deepEqual(changed, [], "tables a replay wrote to");
  assert.deepEqual(after.sequences, before.sequences);
});
