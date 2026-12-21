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
import { openSync, readSync, closeSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { LISTED_V2_MIGRATIONS } from "./migration-order.mjs";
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
export function checkBackup(path, now = Date.now(), maxAgeMs = 6 * 3600_000) {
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
}

async function applyV2(client, entry) {
  const ledger = `INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('v2',${literal(entry.name)},${literal(entry.sha256)});`;
  // A file with its own BEGIN/COMMIT gets the ledger row inside that transaction; any other is wrapped in one.
  const own = /^(?:\s*(?:--[^\n]*)?\n)*\s*BEGIN;/u.test(entry.sql) && /COMMIT;\s*$/u.test(entry.sql);
  const sql = own ? entry.sql.replace(/COMMIT;\s*$/u, `${ledger}\nCOMMIT;\n`) : `BEGIN;\n${entry.sql}\n;\n${ledger}\nCOMMIT;\n`;
  try { await client.query(sql); } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
}
const literal = value => `'${String(value).replaceAll("'", "''")}'`;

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
    const commonPending = pending.filter(entry => entry.kind === "common");
    if (commonPending.length) {
      // The shared runner skips what its own ledger (public.jobguard_schema_migration) already has, as on every
      // rehearsal start. Same step and same temporary grants as the bootstrap.
      const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
      await provisionSyntheticSchema(client, database, targets.runtimePassword);
      for (const entry of commonPending) {
        await client.query(`INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('common',$1,$2)`, [entry.name, entry.sha256]);
      }
      // graphile-worker's own tables, in case the release moved its version (the queue login needs CREATE briefly).
      const { runMigrations } = await import("../../apps/api/node_modules/graphile-worker/dist/index.js");
      await client.query(`GRANT CREATE ON DATABASE "${database}" TO jobguard_v2_queue`);
      try { await runMigrations({ connectionString: targets.graphileUrl }); }
      finally { await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`); }
    }
    for (const entry of pending.filter(e => e.kind === "v2")) await applyV2(client, entry);
    if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update: the pilot marker changed; restore the backup");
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
