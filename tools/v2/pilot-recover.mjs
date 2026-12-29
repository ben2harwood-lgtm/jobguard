// PH-3 review Q8 A13.5/A13.6 and Q9: the recovery after a failed or interrupted pilot update (runbook section 5), run
// by deploy/pilot/recover.sh in the pilot image. It puts back the live database exactly as it was before that update,
// and nothing else:
// - only when the live database is the pilot one and its latest update is "running" or "failed" (nothing else to
//   recover from), and only from the dump that update itself took and restored (its state row names the file and its
//   sha-256): no file can be chosen, so an older backup can't be put back over later work. The update's write freeze
//   has kept every app login out of the database since before that dump was taken, so no work was done after it;
// - the server's roles, memberships and server-wide settings must be exactly what they were when that dump was
//   checked (a database restore can't bring them back, so a change to them is refused here, not carried over);
// - the dump is restored whole into a new database (jobguard_v2_recovering; an existing one is replaced only if it is
//   an earlier copy this tooling made with nothing connected), closed to app logins, given the live database's owner,
//   grants and settings as recorded, and then must hold exactly the rows and the security objects (every policy,
//   grant, routine, table setting) the update recorded from its own restore of the same file, must carry the pilot
//   marker and no update hold;
// - a "recovering" row then holds its start gate, and only then, with nothing connected, the live database is renamed
//   jobguard_v2_failed_<time> and the recovered one takes the name jobguard_v2_local (the target is never a name
//   anyone types: both names are fixed here). Under that name (a firm's sign-in binds only there) it must pass the
//   security-object and marker checks again, the firm-lock guard and the cross-firm probe, with no structural or
//   pending finding the database didn't have when the update recorded it, or the names are swapped back. A recovery
//   stopped after the swap finds its "recovering" row and finishes these checks when run again. The failed database
//   is kept for looking into, closed, with every grant but its owner's taken away; a "recovered" row opens the start
//   gate and the write freeze is lifted;
// - review Q12 A13.6: before any of that is let stand, the update's write watch (pilot-backup.mjs) must show that no
//   session but the update's own committed anything in the replaced database after the dump (the freeze can't keep
//   out the updater's own superuser login). If one did, or the watch is gone, the names are swapped back and the
//   recovery refuses, writing what it found to a file beside the dumps; it goes ahead only when run again with that
//   exact list's sha-256 (--accept-later-writes), by a person who has looked and accepts losing it. Review Q13: the
//   watch must still start where the update recorded it (not replaced, never read past); a list cut off at its limit
//   or a watch that fails that is never accepted.
// A frozen database whose latest update finished, or that has no update recorded (an update stopped before its
// "running" row was written, review Q12), changed nothing: the freeze is only lifted.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { PILOT_ENV, deploymentMode, pilotSettings } from "./pilot-bootstrap.mjs";
import { UPDATE_BLOCKED, UPDATE_STATE, createUpdateState } from "./pilot-ledger.mjs";
import { CLUSTER_WIDE, LIMITS, UPDATE_APPLICATION, contentDigest, firmSeparationProblems, securitySnapshot, separationLost, shown, withLimits } from "./pilot-update.mjs";
import { BACKUP_NAME, DISPOSABLE, TOOL_LIMITS, applyDatabaseSettings, databaseSettings, dropDisposable, dropWriteWatch, fileSha256, laterWrites, mapSha256, openWrites, quoteIdent, restoreInto } from "./pilot-backup.mjs";

export const RECOVERING = "jobguard_v2_recovering";
/** The file in the backup folder that tells deploy/pilot/recover.sh what the recovery did: restored or unfrozen. */
export const RECOVER_OUTCOME = ".recover-outcome";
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

/** The database's own security objects (securitySnapshot without the server-wide part and the database's settings). */
async function localObjects(client) {
  const objects = {};
  for (const [key, hash] of await securitySnapshot(client)) if (!CLUSTER_WIDE.test(key) && !/^(?:database|role-setting):/u.test(key)) objects[key] = hash;
  return objects;
}

/** Ends a check that fails after the swap: the names go back and the failed database holds everything again. */
async function swapBack(control, failed, text) {
  const { rows } = await control.query("SELECT datname FROM pg_database WHERE datname = ANY($1)", [[failed, RECOVERING]]);
  const names = new Set(rows.map(row => row.datname));
  if (!names.has(failed) || names.has(RECOVERING)) refuse(`${text}; the restored database stays in place, held (its "recovering" row keeps the apps stopped), because ${failed} ${names.has(failed) ? `can't take the name back while ${RECOVERING} exists` : "is missing"}`);
  await control.query(`ALTER DATABASE ${database} RENAME TO ${RECOVERING}`);
  await control.query(`COMMENT ON DATABASE ${RECOVERING} IS '${DISPOSABLE}'`);
  await control.query(`ALTER DATABASE ${quoteIdent(failed)} RENAME TO ${database}`);
  refuse(`${text}; the names were swapped back, nothing was changed`);
}

/**
 * The checks on the restored database that need its real name, then the start gate (review Q9): the recorded
 * security objects and the pilot marker again, and firm separation: the firm-lock guard and the cross-firm probe
 * must find nothing, and no structural or pending finding the database didn't have when the update recorded it.
 * Until all of that passes, its "recovering" row holds the apps and the write freeze holds every app login.
 */
async function finish(control, openDatabase, { record, want, failed, update, backupDir, acceptLaterWrites, laterWritesLimit, onNoted }) {
  if (!want.watched) await checkLaterWrites(control, openDatabase, { failed, update, backupDir, acceptLaterWrites, from: want.watch?.from, limit: laterWritesLimit });
  let problems;
  try {
    // Review BA29: the server's roles, memberships and role settings are checked again here, so a recovery resumed
    // after a stop (which comes straight here) can't open the pilot after a server-wide change made meanwhile.
    const roles = differences(want.cluster, await clusterNow(control));
    const placed = await openDatabase(database);
    try {
      const changed = differences(want.objects, await localObjects(placed));
      if (roles.length) problems = [`the server's roles or memberships changed since update ${update} took its dump, and restoring the database can't undo that: ${list(roles)}`];
      else if (await deploymentMode(placed) !== "pilot") problems = ["the restored database is not marked pilot"];
      else if (changed.length) problems = [`its security objects are not the ones update ${update} recorded: ${list(changed)}`];
      else problems = separationLost(await firmSeparationProblems(placed), want.separation ?? {});
    } finally { await placed.end(); }
  } catch (error) { problems = [`the check could not run: ${error.message}`]; }
  // Review BA29 (Claude round 9, A): once the write watch's result is noted and the slot dropped, the failed database
  // can't be checked again (its watch is gone), so swapping it back would leave a pilot no later run can recover.
  // The restored database keeps the live name, held by its "recovering" row and closed to app logins, until the cause
  // is put right and recover.sh is run again.
  if (problems.length && want.watched) refuse(`the restored database fails its checks under the live name: ${shown(problems)}; it stays in place, held (its "recovering" row keeps the apps stopped and the write freeze keeps app logins out), because its write watch has already been read and dropped: put the cause right, then run deploy/pilot/recover.sh again`);
  if (problems.length) await swapBack(control, failed, `the restored database fails its checks under the live name: ${shown(problems)}`);
  const { rows: grants } = await control.query(`SELECT DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(x.grantee::regrole::text) END AS grantee
    FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) x WHERE d.datname = $1 AND x.grantee <> d.datdba`, [failed]);
  for (const row of grants) await control.query(`REVOKE ALL ON DATABASE ${quoteIdent(failed)} FROM ${row.grantee}`);
  // Review Q12: the watch has done its work; its result is noted on the "recovering" row first, so a recovery stopped
  // after the slot is dropped doesn't find it missing when it resumes.
  const noted = await openDatabase(database);
  try {
    await noted.query(`UPDATE ${UPDATE_STATE} SET recovery = recovery || '{"watched": true}'::jsonb
      WHERE id = (SELECT max(id) FROM ${UPDATE_STATE}) AND state = 'recovering'`);
  } finally { await noted.end(); }
  await dropWriteWatch(control);
  await onNoted?.(); // tests only: a recovery stopped after the watch was noted and dropped
  // Review Q11: the freeze is lifted first, while the "recovering" row still holds the start gate, then "recovered" is
  // written. A stop between the two leaves "recovering" (the next run finishes it); a stop after leaves both done.
  await openWrites(control, database);
  const now = await openDatabase(database);
  try {
    await now.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, backup_file, state, detail, finished_at)
      VALUES ($1, $2, $3, 'recovered', $4, clock_timestamp())`, [record.release_sha256, record.backup_sha256, record.backup_file,
      `recovered from update ${update}'s pre-update dump; the database as that update left it is kept as ${failed}`]);
    const { rows: [held] } = await now.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
    if (held.blocked) throw new Error(`Pilot recovery: the recovered database is still held (${held.blocked})`);
  } finally { await now.end(); }
}

/**
 * Review Q12 A13.6: what the write watch holds for the database the recovery replaced (now named `failed`; the watch
 * follows it through the rename, so nothing committed up to the swap is missed). Anything another session committed
 * after the update's dump, or a watch that is gone, swaps the names back and refuses, writing the list to
 * later-writes-update-<id>-<sha>.txt in the backup folder, unless acceptLaterWrites is that exact list's sha-256.
 */
async function checkLaterWrites(control, openDatabase, { failed, update, backupDir, acceptLaterWrites, from, limit }) {
  let seen;
  try {
    const replaced = await openDatabase(failed);
    try { seen = await laterWrites(replaced, { from, limit }); } finally { await replaced.end(); }
  } catch (error) { seen = { lost: `the write watch could not be read (${error.message})` }; }
  if (!seen.lost && !seen.changes.length) return;
  const text = seen.lost
    ? `update ${update}: ${seen.lost}, so work committed after its pre-update dump can't be ruled out\n`
    : `update ${update}: row changes committed in ${database} after its pre-update dump by sessions other than the update's own${seen.more ? " (the first ones only; there are more)" : ""}:\n${seen.changes.join("\n")}\n`;
  const sha = createHash("sha256").update(text).digest("hex");
  // Review Q13: only a whole list, from a watch that runs unbroken from the dump, can be accepted. A list cut off at
  // the limit, or a watch that is gone, replaced or read past, can hide work nobody saw, so it is never accepted.
  const acceptable = !seen.lost && !seen.more;
  if (acceptable && acceptLaterWrites === sha) {
    console.warn(`Pilot recovery: going ahead although ${seen.lost ? "the write watch is gone" : "later work is lost"} (accepted: ${sha})`);
    return;
  }
  const file = `later-writes-update-${update}-${sha.slice(0, 12)}.txt`;
  let saved = "";
  try { writeFileSync(join(backupDir, file), text, { mode: 0o600 }); saved = ` (written to ${file} in the backup folder)`; } catch (error) { saved = ` (it could not be written to the backup folder: ${error.message})`; }
  const what = seen.lost ? seen.lost : `${seen.more ? "more than " : ""}${seen.changes.filter(line => line.startsWith("COMMIT")).length} transaction(s) another session committed after update ${update}'s dump would be lost`;
  const next = acceptable
    ? `Look into it; to recover anyway, accepting that loss, run deploy/pilot/recover.sh --accept-later-writes ${sha}`
    : `This can't be accepted (${seen.lost ? "nothing after the dump can be ruled out" : "the list is cut off, so it may not show all of it"}): keep the apps stopped and the failed update's database as it is, and follow runbook section 5 (later work the recovery can't account for)`;
  await swapBack(control, failed, `${what}${saved}. ${next}`);
}

/**
 * @param control  the admin login connected to the server's maintenance database (postgres), never to the live one
 * @param {{ backupDir: string, databaseUrl: string, openDatabase: (name: string) => Promise<{ query: Function, end: Function }>,
 *   tools?: object, toolLimits?: object, when?: Date, onSwapped?: () => unknown }} options  databaseUrl: the admin login's
 *   address (any database); onSwapped is for tests only (main never passes it)
 * @returns {Promise<{ update: number, failed: string, file: string, resumed: boolean }>}
 */
export async function recoverPilot(control, { backupDir, databaseUrl, openDatabase, tools, toolLimits = TOOL_LIMITS, when = new Date(), onSwapped, onNoted, acceptLaterWrites, laterWritesLimit } = {}, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) refuse(`it requires JOBGUARD_ENV=${PILOT_ENV}`);
  if (!backupDir) refuse("no backup folder (deploy/pilot/recover.sh passes --backup-dir)");
  if ((await control.query("SELECT current_database() AS name")).rows[0].name === database) refuse(`connect it to the maintenance database, not ${database}`);

  // 1. What the failed update recorded, read from the live database as it is now.
  const live = await openDatabase(database);
  let record, present;
  try {
    if (await deploymentMode(live) !== "pilot") refuse(`${database} is not marked pilot`);
    present = (await live.query("SELECT to_regclass($1) IS NOT NULL AS present", [UPDATE_STATE])).rows[0].present;
    if (present) ({ rows: [record] } = await live.query(`SELECT id, state, release_sha256, backup_sha256, backup_file, recovery FROM ${UPDATE_STATE} ORDER BY id DESC LIMIT 1`));
  } finally { await live.end(); }

  // Review Q9: a recovery stopped after the swap left its "recovering" row (written before the swap) holding the
  // restored database; finish its checks now.
  if (record?.state === "recovering") {
    const resume = record.recovery?.resume;
    if (!resume?.failed || !resume.update) refuse(`the "recovering" row ${record.id} doesn't say what it recovered from`);
    await finish(control, openDatabase, { record, want: record.recovery, failed: resume.failed, update: resume.update, backupDir, acceptLaterWrites, laterWritesLimit, onNoted });
    return { update: Number(resume.update), failed: resume.failed, file: record.backup_file, resumed: true };
  }
  // Review Q11/Q12: a frozen database whose latest update finished (done or recovered), or with no update recorded at
  // all, was left by an update or recovery stopped after its last change, or by an update stopped before its
  // "running" row was written (it changes nothing before that row is committed), and before the freeze was lifted:
  // nothing to put back, so the freeze is lifted, the write watch dropped, and that is all.
  if (!record || ["done", "recovered"].includes(record.state)) {
    const { rows: [db] } = await control.query("SELECT datconnlimit FROM pg_database WHERE datname = $1", [database]);
    if (db?.datconnlimit === 0) {
      await openWrites(control, database);
      await dropWriteWatch(control);
      return { update: record ? Number(record.id) : null, failed: null, file: null, resumed: true, unfrozen: true };
    }
    if (!present) refuse("this database has no update state, so no update to recover from");
  }
  if (!record || !["running", "failed"].includes(record.state)) refuse(`the latest update is ${record ? `"${record.state}"` : "missing"}: there is nothing to recover from (the apps' start gate is not held by an update)${record?.state === "recovered" ? "; if recover.sh stopped after the restore, the apps go back on the image from before the update: docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d (runbook section 5)" : ""}`);
  if (!record.backup_file || !record.recovery) refuse(`update ${record.id} recorded no pre-update dump to recover from`);
  if (!BACKUP_NAME.test(record.backup_file)) refuse(`update ${record.id} names an unexpected dump file`);
  let want = record.recovery;

  // 2. Only that update's own dump, byte for byte.
  const file = join(backupDir, record.backup_file);
  let sha;
  try { sha = await fileSha256(file); } catch { refuse(`the pre-update dump ${record.backup_file} of update ${record.id} is not in ${backupDir}`); }
  if (sha !== record.backup_sha256) refuse(`${record.backup_file} is not the file update ${record.id} took (its sha-256 differs)`);

  // 3. The server's roles must be as they were (a restore can't bring them back).
  const roles = differences(want.cluster, await clusterNow(control));
  if (roles.length) refuse(`the server's roles or memberships changed since update ${record.id} took its dump, and restoring the database can't undo that: ${list(roles)}`);

  // 4. Restore into the fixed recovery name (an existing database there is replaced only if it is an earlier copy of
  // ours with nothing connected, review Q9), closed to every app login, with the live database's own settings, and
  // check it whole.
  const options = { tools, limits: toolLimits, application: UPDATE_APPLICATION };
  try {
    await dropDisposable(control, RECOVERING);
  } catch (error) { refuse(error.message); }
  await restoreInto(control, RECOVERING, file, databaseUrl, { ...options, owner: want.database.owner });
  await applyDatabaseSettings(control, RECOVERING, want.database);
  const failed = failedName(when);
  const copy = await openDatabase(RECOVERING);
  try {
    if (mapSha256(await contentDigest(copy)) !== want.content) refuse(`the restored dump does not hold the rows update ${record.id} recorded`);
    const changed = differences(want.objects, await localObjects(copy));
    if (changed.length) refuse(`the restored database's security objects are not the ones update ${record.id} recorded: ${list(changed)}`);
    const settings = await databaseSettings(copy);
    if (settings.owner !== want.database.owner
      || await grantsOf(copy, settings.acl, settings.owner) !== await grantsOf(copy, want.database.acl, want.database.owner)
      || JSON.stringify(settings.settings) !== JSON.stringify(want.database.settings)) {
      refuse("the restored database's owner, grants or settings are not the live database's");
    }
    if (await deploymentMode(copy) !== "pilot") refuse("the restored database is not marked pilot");
    // Review BA29: a dump taken by a pilot's first update has no update state (the update adds it after its dump), so
    // the recovery adds it here, and what finish() checks under the live name is the copy as it is after that: the
    // recorded objects plus exactly the ones createUpdateState made, nothing changed or removed.
    if (!(await copy.query("SELECT to_regclass($1) IS NOT NULL AS present", [UPDATE_STATE])).rows[0].present) {
      await createUpdateState(copy);
      const objects = await localObjects(copy);
      const touched = differences(want.objects, objects).filter(key => key in want.objects);
      if (touched.length) refuse(`adding the update state to the restored database changed recorded security objects: ${list(touched)}`);
      want = { ...want, objects };
    }
    const { rows: [held] } = await copy.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
    if (held.blocked) refuse(`the restored database is itself held (${held.blocked})`);
    // Review Q9: the hold goes on before the restored database takes the live name, and stays until finish() has
    // passed every check under that name.
    await copy.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, backup_file, recovery, state, detail)
      VALUES ($1, $2, $3, $4, 'recovering', $5)`, [record.release_sha256, record.backup_sha256, record.backup_file,
      JSON.stringify({ ...want, resume: { update: Number(record.id), failed } }),
      `recovery from update ${record.id}'s pre-update dump: checks under the live name not finished; run deploy/pilot/recover.sh again`]);
  } finally { await copy.end(); }

  // 5. Swap the names, with nothing connected to either (the apps are stopped, and the write freeze lets only the
  // superuser in). The failed database stays closed to app logins.
  // A session that is just ending (a refused connection attempt, a stopped app) gets up to 10 s to go.
  for (const deadline = Date.now() + 10_000; ;) {
    const { rows: [busy] } = await control.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname IN ($1, $2) AND pid <> pg_backend_pid() AND backend_type IN ('client backend', 'walsender')`, [database, RECOVERING]);
    if (!busy.n) break;
    if (Date.now() >= deadline) refuse(`${busy.n} session(s) are still connected to ${database} or ${RECOVERING}: stop the apps first`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await control.query(`ALTER DATABASE ${database} CONNECTION LIMIT 0`);
  await control.query(`COMMENT ON DATABASE ${RECOVERING} IS NULL`);
  await control.query(`ALTER DATABASE ${database} RENAME TO ${failed}`);
  try {
    await control.query(`ALTER DATABASE ${RECOVERING} RENAME TO ${database}`);
  } catch (error) {
    await control.query(`ALTER DATABASE ${failed} RENAME TO ${database}`);
    await control.query(`COMMENT ON DATABASE ${RECOVERING} IS '${DISPOSABLE}'`).catch(() => undefined);
    refuse(`could not move the recovered database into place (${error.message}); nothing was changed`);
  }

  await onSwapped?.(); // tests only: a recovery stopped here, or the database changed under it
  // 6. Under the live name: the checks, then the start gate and the write freeze open.
  await finish(control, openDatabase, { record, want, failed, update: record.id, backupDir, acceptLaterWrites, laterWritesLimit, onNoted });
  return { update: Number(record.id), failed, file: record.backup_file, resumed: false };
}

/** Review BA29: writes what a successful recovery did (restored, or unfrozen only) for deploy/pilot/recover.sh. */
export function recordOutcome(backupDir, done) {
  writeFileSync(join(backupDir, RECOVER_OUTCOME), `${done.unfrozen ? "unfrozen" : "restored"}\n`, { mode: 0o600 });
}

async function main() {
  const settings = pilotSettings(process.env);
  const [expectedSystemId, flag, backupDir, ...rest] = process.argv.slice(2);
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot recovery requires the PostgreSQL server identity");
  if (flag !== "--backup-dir" || !backupDir) throw new Error("Pilot recovery requires --backup-dir <folder holding the pre-update dumps>");
  // Review Q12: only the sha-256 of the exact list of later work a refusal wrote, which a person has looked at.
  if (rest.length && (rest.length !== 2 || rest[0] !== "--accept-later-writes" || !/^[0-9a-f]{64}$/u.test(rest[1]))) {
    throw new Error("Pilot recovery: the only other option is --accept-later-writes <the sha-256 a refusal printed>");
  }
  const acceptLaterWrites = rest[1];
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
    const done = await recoverPilot(control, { backupDir, databaseUrl: settings.migrationUrl, openDatabase, acceptLaterWrites });
    // Review BA29: recover.sh puts the apps back on the image from before the update only after a real database
    // rollback. It reads which one happened from this file (written only on success; recover.sh removes it first).
    recordOutcome(backupDir, done);
    if (done.unfrozen) { console.log(`V2 pilot: nothing to recover (${done.update ? `update ${done.update} finished` : "no update was recorded"}); the write freeze left was lifted`); return; }
    console.log(`V2 pilot recovered${done.resumed ? " (an interrupted recovery, finished)" : ""} from update ${done.update}'s pre-update dump ${done.file}; the database as that update left it is kept as ${done.failed}`);
  } finally { await control.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
