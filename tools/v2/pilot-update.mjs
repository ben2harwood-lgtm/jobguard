// PH-3: the update route for a live pilot database (runbook section 5, "Updates").
//
// The pilot bootstrap (pilot-bootstrap.mjs) runs once and refuses a marked database, so after the first deploy no
// migration could reach the pilot. This is the only other way in, and it is narrow:
// - only a database carrying the immutable "pilot" marker and the migration ledger the bootstrap wrote;
// - only with a fresh pg_dump of that database on disk first (deploy/pilot/update.sh takes it);
// - every migration already applied must still be in this release, byte for byte (sha-256), or nothing runs;
// - it applies only the migrations the ledger doesn't have, and only when they come after everything applied,
//   in register order (the shared runner's list, then the V2 closed list, then the late V2 list by number);
// - it never seeds, never writes a firm, user, job or money row itself, never touches the marker; with nothing new
//   it changes nothing, so running it twice is safe.
import { spawnSync } from "node:child_process";
import { openSync, readSync, closeSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { LISTED_V2_MIGRATIONS, definedObjects } from "./migration-order.mjs";
import { PILOT_ENV, deploymentMode, pilotSettings } from "./pilot-bootstrap.mjs";
import { LEDGER, keyOf, pilotMigrationPlan } from "./pilot-ledger.mjs";

export { LEDGER, pilotMigrationPlan, recordPilotLedger } from "./pilot-ledger.mjs";
const LOCK = "SELECT pg_advisory_lock(hashtext('jobguard_v2_local_bootstrap'))";
const UNLOCK = "SELECT pg_advisory_unlock(hashtext('jobguard_v2_local_bootstrap'))";

/**
 * Compares the ledger with this release. Refuses (throws) on a migration the release doesn't have, on a changed one,
 * or on a new one that would run before something already applied. Returns the new ones, in order.
 */
export function pendingMigrations(ledgerRows, plan) {
  const planned = new Map(plan.map((entry, index) => [keyOf(entry), { entry, index }]));
  const applied = new Set();
  for (const row of ledgerRows) {
    const key = keyOf(row);
    const match = planned.get(key);
    if (!match) throw new Error(`Pilot update refused: the database has ${key}, which this release does not (unknown migration)`);
    if (match.entry.sha256 !== row.sha256) throw new Error(`Pilot update refused: ${key} changed since it was applied (drift)`);
    applied.add(key);
  }
  const pending = plan.map((entry, index) => ({ entry, index })).filter(({ entry }) => !applied.has(keyOf(entry)));
  for (const kind of ["common", "v2"]) {
    const lastApplied = Math.max(-1, ...plan.map((entry, index) => (entry.kind === kind && applied.has(keyOf(entry)) ? index : -1)));
    const early = pending.find(({ entry, index }) => entry.kind === kind && index < lastApplied);
    if (early) throw new Error(`Pilot update refused: ${keyOf(early.entry)} is new but comes before migrations already applied (out of order)`);
  }
  if (pending.some(({ entry }) => entry.kind === "v2" && LISTED_V2_MIGRATIONS.includes(entry.name))) {
    throw new Error("Pilot update refused: the closed V2 list never gains entries");
  }
  return pending.map(({ entry }) => entry);
}

/**
 * The backup the update needs: a pg_dump custom-format file of jobguard_v2_local, written in the last 6 hours.
 * deploy/pilot/update.sh takes it, with the apps stopped, just before the update.
 */
export function checkBackup(path, now = Date.now(), maxAgeMs = 6 * 3600_000, pgRestore = "pg_restore") {
  if (!path) throw new Error("Pilot update refused: no backup (pass --backup <pg_dump file>)");
  let stat;
  try { stat = statSync(path); } catch { throw new Error("Pilot update refused: the backup file does not exist"); }
  if (!stat.isFile() || stat.size < 64) throw new Error("Pilot update refused: the backup is not a pg_dump file");
  if (stat.mtimeMs > now + 60_000 || now - stat.mtimeMs > maxAgeMs) throw new Error("Pilot update refused: the backup is older than 6 hours");
  const head = Buffer.alloc(Math.min(stat.size, 4096));
  const fd = openSync(path, "r");
  try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  // Custom format: "PGDMP" magic, then a header that names the dumped database.
  if (head.subarray(0, 5).toString("latin1") !== "PGDMP" || !head.includes(Buffer.from(database))) {
    throw new Error(`Pilot update refused: the backup is not a pg_dump -Fc of ${database}`);
  }
  // The header alone doesn't prove the file is whole: a custom dump keeps its contents list at the start. Read every
  // byte back through pg_restore (to /dev/null) wherever it is installed. The pilot image has no PostgreSQL client,
  // so deploy/pilot/update.sh does the same full read with the server's own pg_restore before calling the update.
  const restore = spawnSync(pgRestore, ["--file=/dev/null", path], { stdio: ["ignore", "ignore", "pipe"], timeout: 30 * 60_000 });
  if (restore.error?.code === "ENOENT") return "header";
  if (restore.status !== 0) throw new Error("Pilot update refused: the backup cannot be read back whole (pg_restore failed)");
  return "whole";
}

/** The SQL that applies one V2 file and records it, in one transaction. Refuses a file with any other shape. */
export function v2Transaction(entry, extra = "") {
  const ledger = `INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('v2',${literal(entry.name)},${literal(entry.sha256)});${extra}`;
  // Trailing blank and comment lines don't count, so a note after COMMIT can't split the file from its ledger row.
  const lines = entry.sql.split("\n");
  while (lines.length && /^\s*(?:--.*)?$/u.test(lines.at(-1))) lines.pop();
  const body = lines.join("\n");
  const finalCommit = /\bCOMMIT;[ \t]*(?:--[^\n]*)?$/u;
  const own = /^(?:\s*(?:--[^\n]*)?\n)*\s*BEGIN;/u.test(body) && finalCommit.test(body);
  if (own) return body.replace(finalCommit, `${ledger}\nCOMMIT;\n`);
  if (/^\s*(?:BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\s*;/imu.test(body)) {
    throw new Error(`Pilot update refused: ${entry.name} controls its own transaction in a shape the update can't record safely`);
  }
  return `BEGIN;\n${body}\n;\n${ledger}\nCOMMIT;\n`;
}

async function applyV2(client, entry, extra) {
  const sql = v2Transaction(entry, extra);
  try { await client.query(sql); } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
}
const literal = value => `'${String(value).replaceAll("'", "''")}'`;

/**
 * Every routine and row-security policy in the app's schemas (definition, owner, grants, security settings), and
 * every table's row-security switches: what the firm locks and the pilot sign-in checks are made of.
 */
export async function securitySnapshot(client) {
  const { rows } = await client.query(`
    SELECT 'function:' || p.oid::regprocedure::text AS key,
      md5(pg_get_functiondef(p.oid) || '|' || p.proowner::regrole::text || '|' || coalesce(p.proacl::text, '') || '|' ||
          p.prosecdef::text || '|' || coalesce(p.proconfig::text, '')) AS hash, p.proname::text AS name
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('app', 'control_plane', 'identity', 'public') AND p.prokind IN ('f', 'p')
    UNION ALL
    SELECT 'policy:' || c.oid::regclass::text || '.' || pol.polname,
      md5(coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ||
          '|' || pol.polcmd::text || '|' || pol.polpermissive::text || '|' ||
          array_to_string(ARRAY(SELECT r::regrole::text FROM unnest(pol.polroles) r ORDER BY 1), ',')), pol.polname::text
    FROM pg_policy pol JOIN pg_class c ON c.oid = pol.polrelid
    UNION ALL
    SELECT 'table:' || c.oid::regclass::text, c.relrowsecurity::text || c.relforcerowsecurity::text, c.relname::text
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('app', 'control_plane', 'identity') AND c.relkind IN ('r', 'p')`);
  return new Map(rows.map(row => [row.key, row]));
}

/** Objects the update changed or removed that no new migration names: the firm locks must survive every update. */
export function unexplainedChanges(before, after, pending) {
  const text = pending.map(entry => entry.sql.toLowerCase()).join("\n");
  const changed = [];
  for (const [key, row] of before) {
    const now = after.get(key);
    if (now?.hash === row.hash) continue;
    if (!text.includes(row.name.toLowerCase())) changed.push(`${key}${now ? "" : " (removed)"}`);
  }
  return changed;
}

/**
 * A release whose shared-runner migrations (not V2 files) are new is refused: V2 migrations patch shared routines
 * (2001's fences, 2276/2343's pilot sign-in checks, firm locks), and a fresh shared definition would silently replace
 * them. The bootstrap and every rehearsal start re-run the whole V2 list to cover that; a live pilot doesn't. Names
 * the shared routines each one defines that V2 migrations also touch.
 */
export function refuseSharedMigrations(pending, plan) {
  const v2 = plan.filter(entry => entry.kind === "v2");
  const v2Names = new Set(v2.map(entry => entry.name));
  const shared = pending.filter(entry => entry.kind === "common" && !v2Names.has(entry.name));
  if (!shared.length) return;
  const v2Text = v2.map(entry => entry.sql.toLowerCase()).join("\n");
  const details = shared.map(entry => {
    const clashes = [...definedObjects(entry.sql)].filter(object => v2Text.includes(object.split(":")[1].split(".").at(-1)));
    return clashes.length ? `${entry.name} (redefines ${clashes.join(", ")}, which V2 migrations patch)` : entry.name;
  });
  throw new Error(`Pilot update refused: new shared-schema migrations ${details.join("; ")}. They could undo V2 firm locks and pilot checks; this release needs a reviewed procedure, not the update`);
}

/**
 * @param {{ runtimePassword: string, graphileUrl: string }} targets  from pilotSettings
 * @param {{ backup: string, plan?: Awaited<ReturnType<typeof pilotMigrationPlan>>, now?: number }} options
 * @returns {Promise<string[]>} the migrations applied ("kind:name"), empty when the database was already current
 */
export async function updatePilot(client, targets, { backup, plan, now } = {}, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) throw new Error(`Pilot update requires JOBGUARD_ENV=${PILOT_ENV}`);
  checkBackup(backup, now);
  await client.query(LOCK);
  try {
    const { rows: [target] } = await client.query("SELECT current_database() AS name");
    if (target.name !== database) throw new Error(`Pilot update requires ${database}`);
    if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update refused: this database is not marked pilot");
    const { rows: [ledger] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [LEDGER]);
    if (!ledger.present) throw new Error("Pilot update refused: no migration ledger (bootstrapped before PH-3)");
    const releasePlan = plan ?? await pilotMigrationPlan();
    const pending = pendingMigrations((await client.query(`SELECT kind,name,sha256 FROM ${LEDGER}`)).rows, releasePlan);
    if (!pending.length) return [];
    refuseSharedMigrations(pending, releasePlan);
    const before = await securitySnapshot(client);
    // A new V2 file in packages/db/migrations is also on the shared runner's list: record it there too, in the same
    // transaction, as the shared runner would have.
    const commonAlso = new Set(pending.filter(entry => entry.kind === "common").map(entry => entry.name));
    for (const entry of pending.filter(e => e.kind === "v2")) {
      const shared = commonAlso.delete(entry.name)
        ? `\nINSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('common',${literal(entry.name)},${literal(releasePlan.find(e => e.kind === "common" && e.name === entry.name).sha256)});` +
          `\nINSERT INTO public.jobguard_schema_migration(migration_name) VALUES (${literal(entry.name)}) ON CONFLICT DO NOTHING;`
        : "";
      await applyV2(client, entry, shared);
    }
    if (commonAlso.size) throw new Error(`Pilot update refused: ${[...commonAlso].join(", ")} pending on the shared list without its V2 entry`);
    // graphile-worker's own tables, in case the release moved its version (the queue login needs CREATE briefly).
    const { runMigrations } = await import("../../apps/api/node_modules/graphile-worker/dist/index.js");
    await client.query(`GRANT CREATE ON DATABASE "${database}" TO jobguard_v2_queue`);
    try { await runMigrations({ connectionString: targets.graphileUrl }); }
    finally { await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`); }
    if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update: the pilot marker changed; restore the backup");
    const unexplained = unexplainedChanges(before, await securitySnapshot(client), pending.filter(e => e.kind === "v2"));
    if (unexplained.length) {
      throw new Error(`Pilot update: firm-lock check failed, these changed without a new migration naming them: ${unexplained.join(", ")}. Keep the apps stopped and restore the backup`);
    }
    return pending.map(keyOf);
  } finally {
    await client.query(UNLOCK);
  }
}

async function main() {
  const settings = pilotSettings(process.env);
  const [expectedSystemId, flag, backup] = process.argv.slice(2);
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot update requires the PostgreSQL server identity");
  if (flag !== "--backup") throw new Error("Pilot update requires --backup <pg_dump file>");
  const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: settings.migrationUrl, max: 1 });
  const client = await pool.connect();
  try {
    await assertPostgresTarget(client, expectedSystemId, false);
    const applied = await updatePilot(client, settings, { backup });
    console.log(applied.length ? `V2 pilot updated: ${applied.join(", ")}` : "V2 pilot already current: nothing applied");
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
