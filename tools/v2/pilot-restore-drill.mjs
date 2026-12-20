#!/usr/bin/env node
// FM-R1: the pilot restore drill. A second person (not the builder) follows
// docs/operations/pilot-hosting.md section 7 and runs this on the pilot host against a SCRATCH PostgreSQL server
// (the `jobguard-restore` compose project), never the live one. It:
//   1. refuses a target that is the live server, or that already holds pilot data;
//   2. restores the decrypted nightly dump into the scratch server (pg_restore --create) and times it;
//   3. checks the copy: no NOT VALID constraint and no row breaking a foreign key; sequences not behind their rows;
//      and, given the live server (read-only), the same security catalog (row security, policies, grants, definer
//      routines) and every row recorded up to the backup time still there with the same pence totals;
//   4. reports what was in flight at the backup time: outbox actions a restart would send, queued graphile jobs,
//      uploads with no row (and rows with no upload), and invoices and payments recorded after the backup;
//   5. writes a dated report with the restore time and the data-loss window, and exits 1 if any check failed.
// The live connection is opened read-only. Nothing here writes to the live database.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { existingDeploymentData } from "./pilot-bootstrap.mjs";

export const DATABASE = "jobguard_v2_local";
const OURS = `n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND n.nspname NOT LIKE 'pg_temp%'
  AND n.nspname NOT LIKE 'pg_toast_temp%'`;
const quoteName = name => `"${String(name).replaceAll('"', '""')}"`;
const quoteTable = (schema, table) => `${quoteName(schema)}.${quoteName(table)}`;
// Outbox states a restarted worker would still try to send.
export const OUTBOX_OPEN = ["pending", "executing", "retryable", "outcome_unknown"];
// The server-set column that dates a row, first match wins (a business date such as recorded_at can be back-dated, so
// it is not used). Tables with neither are not compared by time.
export const TIME_COLUMNS = ["created_at", "server_received_at"];
export const MONEY_TABLE = /(invoice|payment|credit_note|receipt)/u;

/** "20261220T0230Z" (backup.sh's stamp) or any ISO time, as a Date. */
export function backupTime(value) {
  const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})Z$/u.exec(value ?? "");
  const time = stamp ? new Date(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:00Z`) : new Date(value ?? "");
  if (Number.isNaN(time.getTime())) throw new Error(`--backup-at must be the backup stamp (20261220T0230Z) or an ISO time, not ${value}`);
  return time;
}

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/su);
    if (!["--scratch", "--live", "--dump", "--backup-at", "--objects", "--report-dir"].includes(flag)) throw new Error(`Unknown option ${flag}`);
    options[flag.slice(2)] = inline ?? argv[++i];
  }
  // --live is required: comparing server identities is what tells the scratch target from the live one.
  for (const required of ["scratch", "live", "dump", "backup-at"]) if (!options[required]) throw new Error(`--${required} is required`);
  return { ...options, backupAt: backupTime(options["backup-at"]) };
}

/** The scratch server's maintenance URL (database "postgres") and the restored database's URL. */
export function scratchUrls(url) {
  const at = database => Object.assign(new URL(url), { pathname: `/${database}` }).href;
  return { maintenance: at("postgres"), restored: at(DATABASE) };
}

/** PostgreSQL 16 client tools, as on the pilot host (compose runs postgres:16). */
export function requireTools(run = spawnSync) {
  for (const tool of ["pg_restore"]) {
    const result = run(tool, ["--version"], { encoding: "utf8" });
    const major = Number(/(\d+)(?:\.\d+)?/u.exec(result.stdout ?? "")?.[1]);
    if (result.error || major !== 16) throw new Error(`${tool} 16 is needed (the pilot server's version), found: ${(result.stdout ?? result.error?.message ?? "").trim()}`);
  }
}

const readOnly = url => new Pool({ connectionString: url, max: 1, options: "-c default_transaction_read_only=on" });
const systemId = async client => (await client.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;

/**
 * Refuses a scratch target that is the live server, or whose jobguard database holds any firm, user, session or job
 * (the pilot bootstrap's own definition of a non-empty deployment), whatever it is marked. Only a missing or freshly
 * bootstrapped scratch database (the empty practice shell) may be dropped and replaced.
 */
export async function refuseLiveTarget(scratchMaintenance, live) {
  if (!live) throw new Error("Refused: --live is required, to tell the scratch server from the live one.");
  if (await systemId(scratchMaintenance) === await systemId(live)) {
    throw new Error("Refused: the scratch target is the live server. Restore only into the jobguard-restore project.");
  }
  const exists = (await scratchMaintenance.query("SELECT 1 FROM pg_database WHERE datname=$1", [DATABASE])).rowCount > 0;
  if (!exists) return;
  const url = Object.assign(new URL(scratchMaintenance.options.connectionString), { pathname: `/${DATABASE}` }).href;
  const target = readOnly(url);
  try {
    const relation = await existingDeploymentData(target);
    if (relation) {
      throw new Error(`Refused: ${DATABASE} on the scratch target already holds data in ${relation}. ` +
        "That may be live data. Restore only into an empty scratch server (drop the old copy's volume first).");
    }
  } finally { await target.end(); }
}

/** DROP and pg_restore --create into the scratch server; returns the seconds it took. */
export async function restore(scratchMaintenance, scratchUrl, dump, run = spawnSync) {
  const started = performance.now();
  await scratchMaintenance.query(`DROP DATABASE IF EXISTS ${quoteName(DATABASE)} WITH (FORCE)`);
  const result = run("pg_restore", ["--create", "--exit-on-error", `--dbname=${scratchUrls(scratchUrl).maintenance}`, dump],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`pg_restore failed:\n${result.stderr ?? result.error?.message}`);
  return (performance.now() - started) / 1000;
}

// Rows that break a validated foreign key (the same check as the H2 backup-restore test).
export async function brokenForeignKeys(client) {
  const { rows: keys } = await client.query(`SELECT conname, conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(conkey) WITH ORDINALITY k(n,i)
        JOIN pg_attribute a ON a.attrelid=conrelid AND a.attnum=k.n) AS columns,
      (SELECT array_agg(a.attname::text ORDER BY k.i) FROM unnest(confkey) WITH ORDINALITY k(n,i)
        JOIN pg_attribute a ON a.attrelid=confrelid AND a.attnum=k.n) AS parents
    FROM pg_constraint WHERE contype='f' AND convalidated ORDER BY 2,1`);
  const broken = [];
  for (const key of keys) {
    const { rows: [{ n }] } = await client.query(`SELECT count(*)::int AS n FROM ${key.child} c
      WHERE ${key.columns.map(column => `c.${quoteName(column)} IS NOT NULL`).join(" AND ")}
      AND NOT EXISTS (SELECT 1 FROM ${key.parent} p WHERE ${key.columns.map((column, i) => `p.${quoteName(key.parents[i])}=c.${quoteName(column)}`).join(" AND ")})`);
    if (n) broken.push(`${key.child} ${key.conname}: ${n} row(s)`);
  }
  return { checked: keys.length, broken };
}

// The security catalog: the same on the copy as on the live server, or firm isolation could differ.
const SECURITY = {
  "row security": `SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner::regrole::text AS owner,
      (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(c.relacl) a) AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE ${OURS} AND c.relkind IN ('r','p','v','m','S') ORDER BY 1,2`,
  policies: `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies ORDER BY 1,2,3`,
  routines: `SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.proowner::regrole::text AS owner,
      p.prosecdef, p.proconfig, md5(p.prosrc) AS source, (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(p.proacl) a) AS acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE ${OURS} ORDER BY 1,2,3`,
  triggers: `SELECT t.tgrelid::regclass::text AS relation, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) AS def
    FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1,2`,
};

export async function securityDifferences(restored, live) {
  const differences = [];
  for (const [section, sql] of Object.entries(SECURITY)) {
    const [mine, theirs] = await Promise.all([restored.query(sql), live.query(sql)]);
    const key = row => JSON.stringify(row);
    const left = new Set(mine.rows.map(key)), right = new Set(theirs.rows.map(key));
    const missing = theirs.rows.map(key).filter(row => !left.has(row)), extra = mine.rows.map(key).filter(row => !right.has(row));
    if (missing.length || extra.length) differences.push(`${section}: ${missing.length} on live only, ${extra.length} on the copy only` +
      (missing[0] ? ` (first live-only: ${missing[0].slice(0, 200)})` : ""));
  }
  return differences;
}

/** Sequences owned by a column whose next value would reuse an id already in the table. */
export async function sequencesBehind(client) {
  const { rows } = await client.query(`SELECT s.oid::regclass::text AS seq, d.refobjid::regclass::text AS tbl, a.attname::text AS col
    FROM pg_class s JOIN pg_depend d ON d.objid=s.oid AND d.classid='pg_class'::regclass AND d.deptype IN ('a','i')
    JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid WHERE s.relkind='S'`);
  const behind = [];
  for (const row of rows) {
    const { rows: [state] } = await client.query(`SELECT (SELECT last_value FROM ${row.seq}) AS last, (SELECT is_called FROM ${row.seq}) AS called,
      (SELECT max(${quoteName(row.col)})::bigint FROM ${row.tbl}) AS top`);
    if (state.top !== null && BigInt(state.top) > BigInt(state.last) - (state.called ? 0n : 1n)) behind.push(`${row.seq} at ${state.last}, ${row.tbl}.${row.col} max ${state.top}`);
  }
  return behind;
}

// Every table with a dating column, with its *_pence columns, read from the catalog (so new tables are covered).
async function datedTables(client) {
  const { rows } = await client.query(`SELECT c.table_schema AS schema, c.table_name AS "table",
      array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
    FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE t.table_type='BASE TABLE' AND c.table_schema NOT IN ('pg_catalog','information_schema') GROUP BY 1,2 ORDER BY 1,2`);
  return rows.map(row => ({ ...row, time: TIME_COLUMNS.find(column => row.columns.includes(column)),
    pence: row.columns.filter(column => /_pence$/u.test(column)) })).filter(row => row.time);
}

async function tally(client, table, where, at) {
  const sums = table.pence.map(column => `coalesce(sum(${quoteName(column)}),0)::text AS ${quoteName(column)}`);
  const { rows: [row] } = await client.query(`SELECT count(*)::int AS rows${sums.length ? `, ${sums.join(", ")}` : ""}
    FROM ${quoteTable(table.schema, table.table)} WHERE ${quoteName(table.time)} ${where} $1`, [at]);
  return row;
}

/** Rows dated up to the backup time: the copy must hold every one the live server holds, with the same pence. */
export async function rowsAtBackup(restored, live, backupAt) {
  const lost = [], deletedSince = [];
  const tables = await datedTables(restored);
  for (const table of tables) {
    const mine = await tally(restored, table, "<=", backupAt);
    let theirs;
    try { theirs = await tally(live, table, "<=", backupAt); } catch { continue; }
    if (mine.rows < theirs.rows) lost.push(`${table.schema}.${table.table}: ${theirs.rows - mine.rows} row(s) dated before the backup are missing`);
    else if (mine.rows > theirs.rows) deletedSince.push(`${table.schema}.${table.table}: ${mine.rows - theirs.rows} row(s) deleted on live since the backup`);
    else for (const column of table.pence) if (mine[column] !== theirs[column]) lost.push(`${table.schema}.${table.table}.${column}: ${mine[column]} on the copy, ${theirs[column]} on live`);
  }
  return { compared: tables.length, lost, deletedSince };
}

async function exists(client, relation) { return (await client.query("SELECT to_regclass($1) IS NOT NULL AS ok", [relation])).rows[0].ok; }

/** What was in flight at the backup time, read from the copy (and from live, read-only, when given). */
export async function inFlight(restored, live, backupAt, objectKeys = null) {
  const report = { outbox: [], sentSince: [], jobs: null, objectsWithoutRow: null, rowsWithoutObject: null, moneyAfter: null, newestLive: null };
  if (await exists(restored, "app.action_outbox")) {
    report.outbox = (await restored.query(`SELECT id::text, adapter, status, created_at FROM app.action_outbox
      WHERE status = ANY($1) ORDER BY created_at`, [OUTBOX_OPEN])).rows;
    if (live && report.outbox.length) {
      const ids = report.outbox.map(row => row.id);
      report.sentSince = (await live.query(`SELECT id::text, adapter, status FROM app.action_outbox
        WHERE id::text = ANY($1) AND NOT (status = ANY($2))`, [ids, OUTBOX_OPEN])).rows;
    }
  }
  for (const relation of ["graphile_worker._private_jobs", "graphile_worker.jobs"]) {
    if (await exists(restored, relation)) { report.jobs = (await restored.query(`SELECT count(*)::int AS n FROM ${relation}`)).rows[0].n; break; }
  }
  if (objectKeys) {
    const rows = new Set();
    for (const [relation, where] of [["app.evidence_object", ""], ["app.evidence_upload", " WHERE state='verified'"]]) {
      if (await exists(restored, relation)) for (const { key } of (await restored.query(`SELECT object_key AS key FROM ${relation}${where}`)).rows) rows.add(key);
    }
    const stored = new Set(objectKeys);
    report.objectsWithoutRow = [...stored].filter(key => !rows.has(key)).sort();
    report.rowsWithoutObject = [...rows].filter(key => !stored.has(key)).sort();
  }
  if (live) {
    report.moneyAfter = [];
    let newest = null;
    for (const table of await datedTables(live)) {
      const { rows: [{ top }] } = await live.query(`SELECT max(${quoteName(table.time)}) AS top FROM ${quoteTable(table.schema, table.table)}`);
      if (top && (!newest || top > newest)) newest = top;
      if (!MONEY_TABLE.test(table.table)) continue;
      const after = await tally(live, table, ">", backupAt);
      if (after.rows) report.moneyAfter.push({ table: `${table.schema}.${table.table}`, ...after });
    }
    report.newestLive = newest;
  }
  return report;
}

/**
 * With --objects: every evidence row's object key must be in the storage backup. This compares keys only; it does not
 * restore the objects or check their versions, lengths or hashes (see the runbook).
 */
export function objectChecks(flight) {
  if (!flight.rowsWithoutObject) return [];
  return [{ name: "Every evidence row's object key is in the storage backup", ok: flight.rowsWithoutObject.length === 0,
    problems: flight.rowsWithoutObject.map(key => `no object for ${key}`), note: "keys only, not bytes or versions" }];
}

export async function runChecks(restored, live, backupAt) {
  const checks = [];
  const add = (name, problems, note = "") => checks.push({ name, ok: problems.length === 0, problems, note });
  const notValid = (await restored.query("SELECT conrelid::regclass::text || ' ' || conname AS c FROM pg_constraint WHERE NOT convalidated ORDER BY 1")).rows.map(row => row.c);
  const keys = await brokenForeignKeys(restored);
  add("Every constraint is VALID and no row breaks a foreign key", [...notValid.map(c => `NOT VALID: ${c}`), ...keys.broken], `${keys.checked} foreign keys read`);
  add("No sequence would reuse an id", await sequencesBehind(restored));
  if (live) {
    add("Row security, policies, grants, definer routines and triggers match live", await securityDifferences(restored, live));
    const rows = await rowsAtBackup(restored, live, backupAt);
    add("Every row recorded up to the backup time is on the copy, with the same pence", rows.lost,
      `${rows.compared} dated tables compared${rows.deletedSince.length ? `; deleted on live since: ${rows.deletedSince.join("; ")}` : ""}`);
  } else {
    checks.push({ name: "Compared with live", ok: true, problems: [], note: "skipped: no --live given, so the catalog and row checks did not run" });
  }
  return checks;
}

const when = date => date.toISOString().replace(/\.\d+Z$/u, "Z");
export function renderReport({ backupAt, restoreSeconds, checks, flight, finishedAt }) {
  const lossWindow = flight.newestLive ? (new Date(flight.newestLive) - backupAt) / 60000 : null;
  const lines = [`# Pilot restore drill, ${when(finishedAt).slice(0, 10)}`, "",
    `- Backup taken: ${when(backupAt)}`, `- Restore took: ${restoreSeconds.toFixed(1)} s`,
    `- Data-loss window: ${lossWindow === null ? "unknown (no --live)" : `${Math.max(0, lossWindow).toFixed(0)} min (newest live row ${when(new Date(flight.newestLive))})`}`,
    `- Result: ${checks.every(check => check.ok) ? "PASS" : "FAIL"}`, "", "## Checks", ""];
  for (const check of checks) {
    lines.push(`- ${check.ok ? "PASS" : "FAIL"}: ${check.name}${check.note ? ` (${check.note})` : ""}`);
    for (const problem of check.problems.slice(0, 20)) lines.push(`  - ${problem}`);
  }
  lines.push("", "## In flight at the backup time", "",
    `- Outbox actions a restart would send: ${flight.outbox.length}`,
    ...flight.outbox.slice(0, 20).map(row => `  - ${row.id} ${row.adapter} ${row.status}`),
    `- Of those, already finished on live (would be sent twice unless cancelled first): ${flight.sentSince.length}`,
    ...flight.sentSince.slice(0, 20).map(row => `  - ${row.id} ${row.adapter} ${row.status}`),
    `- Queued graphile jobs: ${flight.jobs ?? "no queue table"}`,
    `- Stored objects with no row: ${flight.objectsWithoutRow?.length ?? "not checked (no --objects)"}`,
    ...(flight.objectsWithoutRow ?? []).slice(0, 20).map(key => `  - ${key}`),
    `- Rows whose object is missing: ${flight.rowsWithoutObject?.length ?? "not checked (no --objects)"}`,
    ...(flight.rowsWithoutObject ?? []).slice(0, 20).map(key => `  - ${key}`),
    `- Invoices and payments recorded on live after the backup: ${flight.moneyAfter === null ? "unknown (no --live)" : flight.moneyAfter.reduce((n, row) => n + row.rows, 0)}`,
    ...(flight.moneyAfter ?? []).map(row => `  - ${row.table}: ${row.rows} row(s)`), "");
  return lines.join("\n");
}

export async function drill(options, { run = spawnSync, now = () => new Date() } = {}) {
  requireTools(run);
  const urls = scratchUrls(options.scratch);
  const maintenance = new Pool({ connectionString: urls.maintenance, max: 1 });
  const live = options.live ? readOnly(options.live) : null;
  let restored;
  try {
    await refuseLiveTarget(maintenance, live);
    const restoreSeconds = await restore(maintenance, options.scratch, options.dump, run);
    restored = new Pool({ connectionString: urls.restored, max: 1 });
    const checks = await runChecks(restored, live, options.backupAt);
    const keys = options.objects ? readFileSync(options.objects, "utf8").split("\n").map(line => line.trim()).filter(Boolean) : null;
    const flight = await inFlight(restored, live, options.backupAt, keys);
    checks.push(...objectChecks(flight));
    const finishedAt = now();
    const report = renderReport({ backupAt: options.backupAt, restoreSeconds, checks, flight, finishedAt });
    let path = null;
    if (options["report-dir"]) {
      mkdirSync(options["report-dir"], { recursive: true });
      path = join(options["report-dir"], `restore-drill-${when(finishedAt).replace(/[-:]/gu, "")}.md`);
      writeFileSync(path, report);
    }
    return { ok: checks.every(check => check.ok), report, path, checks, flight, restoreSeconds };
  } finally {
    await Promise.all([maintenance.end(), live?.end(), restored?.end()]);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await drill(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${result.report}\n${result.path ? `Report written to ${result.path}\n` : ""}`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
