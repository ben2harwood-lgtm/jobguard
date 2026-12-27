// PH-3 review Q8 A13.5/A13.6: the recovery after a failed or interrupted pilot update (runbook section 5), run by
// deploy/pilot/recover.sh in the pilot image. It puts back the live database exactly as it was before that update,
// and nothing else:
// - only when the live database is the pilot one and its latest update is "running" or "failed" (nothing else to
//   recover from), and only from the dump that update itself took and restored (its state row names the file and its
//   sha-256): no file can be chosen, so an older backup can't be put back over later work. The apps' start gate has
//   held them stopped since before that dump was taken, so no work was done after it;
// - the server's roles, memberships and server-wide settings must be exactly what they were when that dump was
//   checked (a database restore can't bring them back, so a change to them is refused here, not carried over);
// - the dump is restored whole into a new database (jobguard_v2_recovering), given the live database's owner, grants
//   and settings as recorded, and then must hold exactly the rows and the security objects (every policy, grant,
//   routine, table setting) the update recorded from its own restore of the same file, must carry the pilot marker
//   and no update hold;
// - only then, with nothing connected, the live database is renamed jobguard_v2_failed_<time> and the recovered one
//   takes the name jobguard_v2_local (the target is never a name anyone types: both names are fixed here). Under that
//   name (a firm's sign-in binds only there) it must pass the firm-lock guard and the cross-firm probe, or the names
//   are swapped back. The failed database is kept for looking into, with every grant but its owner's taken away, and
//   a "recovered" row opens the start gate.
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { PILOT_ENV, deploymentMode, pilotSettings } from "./pilot-bootstrap.mjs";
import { UPDATE_BLOCKED, UPDATE_STATE, createUpdateState } from "./pilot-ledger.mjs";
import { CLUSTER_WIDE, LIMITS, UPDATE_APPLICATION, contentDigest, firmSeparationProblems, securitySnapshot, withLimits } from "./pilot-update.mjs";
import { BACKUP_NAME, TOOL_LIMITS, applyDatabaseSettings, databaseSettings, fileSha256, mapSha256, quoteIdent, restoreInto } from "./pilot-backup.mjs";

export const RECOVERING = "jobguard_v2_recovering";
export const failedName = (when = new Date()) => `jobguard_v2_failed_${when.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z").toLowerCase()}`;

const refuse = text => { throw new Error(`Pilot recovery refused: ${text}`); };
const list = keys => `${keys.slice(0, 8).join(", ")}${keys.length > 8 ? `, ... (${keys.length} in all)` : ""}`;

/** Keys where two key -> hash records differ, both ways. */
function differences(want, have) {
  return [...new Set([...Object.keys(want), ...Object.keys(have)])].filter(key => want[key] !== have[key]).sort();
}

/** A database's grants as sorted text, an unset list read as the owner's defaults (what it means). */
async function grantsOf(client, acl, owner) {
  const { rows: [row] } = await client.query(`SELECT array_to_string(ARRAY(SELECT x::text FROM unnest(coalesce($1::aclitem[],
    acldefault('d', (SELECT oid FROM pg_roles WHERE rolname = $2)))) x ORDER BY 1), ',') AS grants`, [acl, owner]);
  return row.grants;
}

/** The server-wide part of securitySnapshot: roles, memberships, role settings that apply in every database. */
async function clusterNow(client) {
  const cluster = {};
  for (const [key, hash] of await securitySnapshot(client)) {
    if (CLUSTER_WIDE.test(key) && (!key.startsWith("role-setting:") || key.endsWith(":*"))) cluster[key] = hash;
  }
  return cluster;
}

/**
 * @param control  the admin login connected to the server's maintenance database (postgres), never to the live one
 * @param {{ backupDir: string, databaseUrl: string, openDatabase: (name: string) => Promise<{ query: Function, end: Function }>,
 *   tools?: object, toolLimits?: object, when?: Date }} options  databaseUrl: the admin login's address (any database)
 * @returns {Promise<{ update: number, failed: string, file: string }>}
 */
export async function recoverPilot(control, { backupDir, databaseUrl, openDatabase, tools, toolLimits = TOOL_LIMITS, when = new Date() } = {}, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) refuse(`it requires JOBGUARD_ENV=${PILOT_ENV}`);
  if (!backupDir) refuse("no backup folder (deploy/pilot/recover.sh passes --backup-dir)");
  if ((await control.query("SELECT current_database() AS name")).rows[0].name === database) refuse(`connect it to the maintenance database, not ${database}`);

  // 1. What the failed update recorded, read from the live database as it is now.
  const live = await openDatabase(database);
  let record;
  try {
    if (await deploymentMode(live) !== "pilot") refuse(`${database} is not marked pilot`);
    if (!(await live.query("SELECT to_regclass($1) IS NOT NULL AS present", [UPDATE_STATE])).rows[0].present) refuse("this database has no update state, so no update to recover from");
    ({ rows: [record] } = await live.query(`SELECT id, state, release_sha256, backup_sha256, backup_file, recovery FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`));
  } finally { await live.end(); }
  if (!record || !["running", "failed"].includes(record.state)) refuse(`the latest update is ${record ? `"${record.state}"` : "missing"}: there is nothing to recover from (the apps' start gate is not held by an update)`);
  if (!record.backup_file || !record.recovery) refuse(`update ${record.id} recorded no pre-update dump to recover from`);
  if (!BACKUP_NAME.test(record.backup_file)) refuse(`update ${record.id} names an unexpected dump file`);
  const want = record.recovery;

  // 2. Only that update's own dump, byte for byte.
  const file = join(backupDir, record.backup_file);
  let sha;
  try { sha = await fileSha256(file); } catch { refuse(`the pre-update dump ${record.backup_file} of update ${record.id} is not in ${backupDir}`); }
  if (sha !== record.backup_sha256) refuse(`${record.backup_file} is not the file update ${record.id} took (its sha-256 differs)`);

  // 3. The server's roles must be as they were (a restore can't bring them back).
  const roles = differences(want.cluster, await clusterNow(control));
  if (roles.length) refuse(`the server's roles or memberships changed since update ${record.id} took its dump, and restoring the database can't undo that: ${list(roles)}`);

  // 4. Restore into the fixed recovery name, give it the live database's own settings, and check it whole.
  const options = { tools, limits: toolLimits, application: UPDATE_APPLICATION };
  await restoreInto(control, RECOVERING, file, databaseUrl, { ...options, owner: want.database.owner });
  await applyDatabaseSettings(control, RECOVERING, want.database);
  const copy = await openDatabase(RECOVERING);
  try {
    if (mapSha256(await contentDigest(copy)) !== want.content) refuse(`the restored dump does not hold the rows update ${record.id} recorded`);
    const objects = {};
    for (const [key, hash] of await securitySnapshot(copy)) if (!CLUSTER_WIDE.test(key) && !/^(?:database|role-setting):/u.test(key)) objects[key] = hash;
    const changed = differences(want.objects, objects);
    if (changed.length) refuse(`the restored database's security objects are not the ones update ${record.id} recorded: ${list(changed)}`);
    const settings = await databaseSettings(copy);
    if (settings.owner !== want.database.owner
      || await grantsOf(copy, settings.acl, settings.owner) !== await grantsOf(copy, want.database.acl, want.database.owner)
      || JSON.stringify(settings.settings) !== JSON.stringify(want.database.settings)) {
      refuse("the restored database's owner, grants or settings are not the live database's");
    }
    if (await deploymentMode(copy) !== "pilot") refuse("the restored database is not marked pilot");
    if ((await copy.query("SELECT to_regclass($1) IS NOT NULL AS present", [UPDATE_STATE])).rows[0].present) {
      const { rows: [held] } = await copy.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
      if (held.blocked) refuse(`the restored database is itself held (${held.blocked})`);
    }
  } finally { await copy.end(); }

  // 5. Swap the names, with nothing connected to either (the apps are stopped). The firm checks run on the recovered
  // database under its real name (a firm's sign-in binds only in jobguard_v2_local), before the start gate opens;
  // if they fail, the names are swapped back and nothing is changed.
  const failed = failedName(when);
  const { rows: [busy] } = await control.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IN ($1, $2) AND pid <> pg_backend_pid()`, [database, RECOVERING]);
  if (busy.n) refuse(`${busy.n} session(s) are still connected to ${database} or ${RECOVERING}: stop the apps first`);
  await control.query(`ALTER DATABASE ${database} RENAME TO ${failed}`);
  try {
    await control.query(`ALTER DATABASE ${RECOVERING} RENAME TO ${database}`);
  } catch (error) {
    await control.query(`ALTER DATABASE ${failed} RENAME TO ${database}`);
    refuse(`could not move the recovered database into place (${error.message}); nothing was changed`);
  }
  let problems;
  try {
    const placed = await openDatabase(database);
    try {
      const firms = await firmSeparationProblems(placed);
      problems = [...firms.locks, ...firms.cross];
    } finally { await placed.end(); }
  } catch (error) { problems = [`the check could not run: ${error.message}`]; }
  if (problems.length) {
    await control.query(`ALTER DATABASE ${database} RENAME TO ${RECOVERING}`);
    await control.query(`ALTER DATABASE ${failed} RENAME TO ${database}`);
    refuse(`the restored database fails firm separation: ${problems.slice(0, 8).join(" | ")}; nothing was changed`);
  }
  const { rows: grants } = await control.query(`SELECT DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(x.grantee::regrole::text) END AS grantee
    FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) x WHERE d.datname = $1 AND x.grantee <> d.datdba`, [failed]);
  for (const row of grants) await control.query(`REVOKE ALL ON DATABASE ${quoteIdent(failed)} FROM ${row.grantee}`);

  // 6. Open the start gate with a record of what happened.
  const now = await openDatabase(database);
  try {
    if (!(await now.query("SELECT to_regclass($1) IS NOT NULL AS present", [UPDATE_STATE])).rows[0].present) await createUpdateState(now);
    await now.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, backup_file, state, detail, finished_at)
      VALUES ($1, $2, $3, 'recovered', $4, clock_timestamp())`, [record.release_sha256, record.backup_sha256, record.backup_file,
      `recovered from update ${record.id}'s pre-update dump; the database as that update left it is kept as ${failed}`]);
    const { rows: [held] } = await now.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
    if (held.blocked) throw new Error(`Pilot recovery: the recovered database is still held (${held.blocked})`);
  } finally { await now.end(); }
  return { update: Number(record.id), failed, file: record.backup_file };
}

async function main() {
  const settings = pilotSettings(process.env);
  const [expectedSystemId, flag, backupDir] = process.argv.slice(2);
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot recovery requires the PostgreSQL server identity");
  if (flag !== "--backup-dir" || !backupDir) throw new Error("Pilot recovery requires --backup-dir <folder holding the pre-update dumps>");
  const { Client } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const openDatabase = async name => {
    const url = new URL(withLimits(settings.migrationUrl));
    url.pathname = `/${name}`;
    const client = new Client({ connectionString: url.href, connectionTimeoutMillis: LIMITS.connectMs });
    await client.connect();
    return client;
  };
  const control = await openDatabase("postgres");
  try {
    await assertPostgresTarget(control, expectedSystemId, false, "postgres");
    const done = await recoverPilot(control, { backupDir, databaseUrl: settings.migrationUrl, openDatabase });
    console.log(`V2 pilot recovered from update ${done.update}'s pre-update dump ${done.file}; the database as that update left it is kept as ${done.failed}`);
  } finally { await control.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
