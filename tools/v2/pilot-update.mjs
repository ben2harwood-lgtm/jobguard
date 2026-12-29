// PH-3: the update route for a live pilot database (runbook section 5, "Updates").
//
// The pilot bootstrap (pilot-bootstrap.mjs) runs once and refuses a marked database, so after the first deploy no
// migration could reach the pilot. This is the only other way in, and it is narrow:
// - only a database carrying the immutable "pilot" marker, the migration ledger and the update state the bootstrap
//   wrote, and only when no earlier update was left unfinished or failed (that needs the recovery first,
//   pilot-recover.mjs);
// - from before its pg_dump until it is done (or until the recovery after a failed run has finished), no login but
//   its own superuser one can connect to the database (the write freeze, review Q9), so nothing can be committed
//   after the dump that a recovery would take away;
// - only after it has itself taken a pg_dump of that database, restored that file whole into a separate copy on the
//   same server and found the copy holds exactly the live data, structure and security objects (checkedBackup);
//   the update's state row names that file and what restoring it gives, for the recovery;
// - every migration already applied must still be in this release, byte for byte (sha-256), or nothing runs;
// - it applies only the migrations the ledger doesn't have, and only when they come after everything applied, in
//   register order (the shared runner's list, then the V2 closed list, then the late V2 list by number);
// - each new V2 file runs in one transaction with its ledger row, and that transaction commits only after the
//   security comparison (every routine, policy, table, grant, role and membership; only the changes reviewed for
//   that exact file in pilot-security-changes.json may differ) and the firm-separation checks pass inside it;
// - it never seeds, never writes a firm, user, job or money row itself, never touches the marker; with nothing new
//   it changes nothing, so running it twice is safe.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { LISTED_V2_MIGRATIONS, definedObjects } from "./migration-order.mjs";
import { PILOT_ENV, deploymentMode, pilotLogins, pilotSettings } from "./pilot-bootstrap.mjs";
import { LEDGER, UPDATE_BLOCKED, UPDATE_STATE, createUpdateState, keyOf, pilotMigrationPlan, sha256 } from "./pilot-ledger.mjs";
import { firmLockFailures } from "./firm-lock/guard.mjs";
import { crossFirmProblems, recordProbeBaseline } from "./firm-lock/cross-firm-probe.mjs";
import { UPDATE_ORIGINS, WRITE_WATCH, databaseSettings, dropDisposable, dropWriteWatch, freezeWrites, mapSha256, markOwnWrites, openWrites, quoteIdent, restoreInto, startWriteWatch, takeDump, unmarkOwnWrites } from "./pilot-backup.mjs";

export { LEDGER, pilotMigrationPlan, recordPilotLedger } from "./pilot-ledger.mjs";
/** The copy the updater restores its pre-update dump into, on the same server, to check it (checkedBackup). */
export const BACKUP_COPY = "jobguard_v2_update_check";
const LOCK_KEY = "hashtext('jobguard_v2_local_bootstrap')";
// Bounds (review A13.8): nothing may wait for ever once the apps are stopped. Every connection the update uses (its
// own, the restored copy's, graphile-worker's) runs under these from its first statement.
export const LIMITS = Object.freeze({ lockWaitMs: 60_000, lockTimeout: "30s", statementTimeout: "15min", connectMs: 30_000 });
const limitSql = limits => `SET lock_timeout = '${limits.lockTimeout}'; SET statement_timeout = '${limits.statementTimeout}'`;
/** Every connection the update opens carries this name, so update.sh can end any it leaves behind (review Q7 A13.8). */
export const UPDATE_APPLICATION = "jobguard-pilot-update";
/** A connection string carrying the limits as server options, and the update's connection name. */
export function withLimits(connectionString, limits = LIMITS) {
  const url = new URL(connectionString);
  url.searchParams.set("options", `-c lock_timeout=${limits.lockTimeout} -c statement_timeout=${limits.statementTimeout}`);
  url.searchParams.set("application_name", UPDATE_APPLICATION);
  return url.href;
}

/**
 * Compares the ledger with this release. Refuses (throws) on a migration the release doesn't have, on a changed one,
 * on a new shared-schema one (refuseSharedMigrations), on a new one that would run before something already applied,
 * or on a shared-list entry that shares a V2 file's name without being byte-for-byte the same file. Returns the new
 * ones, in order.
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
  // A new V2 file in packages/db/migrations is on the shared runner's list too, under the same name. It is one
  // migration only when both entries are the same bytes and both are new; anything else is two different files.
  const v2ByName = new Map(plan.filter(entry => entry.kind === "v2").map(entry => [entry.name, entry]));
  const twins = new Set();
  for (const { entry } of pending.filter(({ entry }) => entry.kind === "common" && v2ByName.has(entry.name))) {
    const twin = v2ByName.get(entry.name);
    if (twin.sha256 !== entry.sha256) {
      throw new Error(`Pilot update refused: common:${entry.name} and v2:${entry.name} share a name but not their contents`);
    }
    if (applied.has(keyOf(twin))) throw new Error(`Pilot update refused: v2:${entry.name} is recorded but its shared-list entry is not`);
    twins.add(keyOf(entry));
  }
  for (const { entry } of pending.filter(({ entry }) => entry.kind === "v2")) {
    if (applied.has(`common:${entry.name}`)) throw new Error(`Pilot update refused: common:${entry.name} is recorded but its V2 entry is not`);
  }
  refuseSharedMigrations(pending.map(({ entry }) => entry), plan);
  // Release order is global; a twin stands at its V2 entry's place.
  const lastApplied = Math.max(-1, ...plan.map((entry, index) => (applied.has(keyOf(entry)) ? index : -1)));
  const early = pending.find(({ entry, index }) => !twins.has(keyOf(entry)) && index < lastApplied);
  if (early) throw new Error(`Pilot update refused: ${keyOf(early.entry)} is new but comes before migrations already applied (out of order)`);
  if (pending.some(({ entry }) => entry.kind === "v2" && LISTED_V2_MIGRATIONS.includes(entry.name))) {
    throw new Error("Pilot update refused: the closed V2 list never gains entries");
  }
  return pending.map(({ entry }) => entry);
}

/**
 * Every table's rows and every sequence's position in a database, as one digest each. Read by the admin login,
 * which reads every row whatever the row security. Review Q1: each row is hashed on its own and the hashes are
 * summed (count, then two 64-bit sums), so a table of any size streams through in constant memory and never builds
 * one large value; the sums don't depend on row order.
 */
export async function contentDigest(client) {
  await client.query("SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres'; SET extra_float_digits = 1; SET bytea_output = 'hex'");
  const { rows: relations } = await client.query(`SELECT c.oid::regclass::text AS name, c.relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'S') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
    ORDER BY 1`);
  const digest = new Map();
  for (const { name, relkind } of relations) {
    const sql = relkind === "S"
      ? `SELECT last_value::text || '/' || is_called::text AS d FROM ${name}`
      : `SELECT count(*)::text || '/' || coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0)::text || '/' ||
           coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0)::text AS d
         FROM (SELECT md5(t::text) AS h FROM ONLY ${name} t) rows`;
    digest.set(name, (await client.query(sql)).rows[0].d);
  }
  return digest;
}

/**
 * The database's structure and its own security objects, for comparing a restored copy with its source (review Q1
 * A13.6, Q7). One row per object: key, `rest` (fields compared exactly) and `exprs` (PostgreSQL's print of an
 * expression or definition). Roles and memberships are the server's, shared by both, and the database's own grants
 * and name differ, so they are left out. Read with search_path empty, as pg_dump prints, so every name is qualified.
 *
 * PostgreSQL prints expressions from their parsed form and a restore re-parses that print, so a restored copy can
 * print the same rule with different casts and brackets. Nothing is stripped or rewritten here (review Q7: that
 * also hid real differences): where a print differs, shapeDifferences asks the copy's own parser whether the live
 * print means what the copy holds.
 */
export async function shapeRows(client) {
  // graphile_worker's own schema is compared too (review Q8 P2): the copy must restore it as the live one has it.
  const user = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";
  const acl = (column, kind, owner) => `coalesce(array_to_string(ARRAY(SELECT x::text FROM unnest(${kind ? `coalesce(${column}, acldefault(${kind}, ${owner}))` : column}) x ORDER BY 1), ','), '')`;
  await client.query("SET search_path = ''");
  try {
    const { rows } = await client.query(`
      SELECT 'column:' || c.oid::regclass::text || '.' || quote_ident(a.attname) AS key, 'default' AS kind, c.oid::regclass::text AS rel,
        quote_ident(a.attname) AS name, concat_ws('|', format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
          -- Review BA29: the column's place among the table's live columns, not attnum, which keeps a dropped
          -- column's gap that a dump and restore closes up.
          (SELECT count(*) FROM pg_attribute b WHERE b.attrelid = c.oid AND b.attnum > 0 AND NOT b.attisdropped AND b.attnum <= a.attnum)) AS rest,
        ARRAY[coalesce(pg_get_expr(d.adbin, d.adrelid), '')] AS exprs
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE ${user} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      UNION ALL
      SELECT 'constraint:' || c.oid::regclass::text || '.' || quote_ident(k.conname), CASE WHEN k.contype = 'c' THEN 'check' ELSE 'exact' END,
        c.oid::regclass::text, quote_ident(k.conname), concat_ws('|', k.contype, k.convalidated), ARRAY[pg_get_constraintdef(k.oid)]
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
      UNION ALL
      SELECT 'index:' || i.indexrelid::regclass::text, 'index', c.oid::regclass::text, quote_ident(ic.relname), '', ARRAY[pg_get_indexdef(i.indexrelid)]
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
      UNION ALL
      SELECT 'sequence:' || s.seqrelid::regclass::text, 'exact', '', '',
        concat_ws('|', format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmax, s.seqmin, s.seqcycle), ARRAY[]::text[]
      FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
      UNION ALL
      SELECT 'function:' || p.oid::regprocedure::text, 'exact', '', '',
        concat_ws('|', p.proowner::regrole::text, ${acl("p.proacl", "'f'", "p.proowner")}, p.prosecdef, coalesce(p.proconfig::text, '')),
        ARRAY[pg_get_functiondef(p.oid)]
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${user} AND p.prokind IN ('f', 'p')
      UNION ALL
      SELECT 'policy:' || c.oid::regclass::text || '.' || quote_ident(pol.polname), 'policy', c.oid::regclass::text, quote_ident(pol.polname),
        concat_ws('|', pol.polcmd, pol.polpermissive, array_to_string(ARRAY(SELECT r::regrole::text FROM unnest(pol.polroles) r ORDER BY 1), ',')),
        ARRAY[coalesce(pg_get_expr(pol.polqual, pol.polrelid), ''), coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '')]
      FROM pg_policy pol JOIN pg_class c ON c.oid = pol.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
      UNION ALL
      SELECT 'relation:' || c.oid::regclass::text, CASE WHEN c.relkind = 'v' THEN 'view' ELSE 'exact' END, c.oid::regclass::text, '',
        concat_ws('|', c.relkind, c.relowner::regrole::text, ${acl("c.relacl", "CASE WHEN c.relkind = 'S' THEN 's'::\"char\" ELSE 'r'::\"char\" END", "c.relowner")},
          c.relrowsecurity, c.relforcerowsecurity, coalesce(c.reloptions::text, '')),
        ARRAY[CASE WHEN c.relkind IN ('v', 'm') THEN coalesce(pg_get_viewdef(c.oid), '') ELSE '' END]
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      UNION ALL
      SELECT 'column-grant:' || c.oid::regclass::text || '.' || quote_ident(a.attname), 'exact', '', '', ${acl("a.attacl")}, ARRAY[]::text[]
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${user} AND a.attacl IS NOT NULL AND NOT a.attisdropped
      UNION ALL
      SELECT 'schema:' || quote_ident(n.nspname), 'exact', '', '', concat_ws('|', n.nspowner::regrole::text, ${acl("n.nspacl", "'n'", "n.nspowner")}), ARRAY[]::text[]
      FROM pg_namespace n WHERE ${user}
      UNION ALL
      SELECT 'trigger:' || c.oid::regclass::text || '.' || quote_ident(t.tgname), 'trigger', c.oid::regclass::text, quote_ident(t.tgname),
        t.tgenabled::text, ARRAY[pg_get_triggerdef(t.oid)]
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND NOT t.tgisinternal
      UNION ALL
      SELECT 'default-acl:' || d.defaclrole::regrole::text || ':' || coalesce(d.defaclnamespace::regnamespace::text, '*') || ':' || d.defaclobjtype::text,
        'exact', '', '', ${acl("d.defaclacl")}, ARRAY[]::text[] FROM pg_default_acl d`);
    keyed(rows, () => true); // refuses two rows under one key
    return rows;
  } finally { await client.query("RESET search_path"); }
}

const REPRINT = '"__pilot_reprint"';
const POLICY_COMMAND = { r: "SELECT", a: "INSERT", w: "UPDATE", d: "DELETE", "*": "ALL" };
/**
 * How the copy's own parser prints the live print of one object: the same thing pg_restore did with the dump, so an
 * object that means the same prints the same. Run on the copy, inside its open transaction, in a savepoint that is
 * rolled back. Returns the exprs array, or null when the live print doesn't parse there (then they differ).
 */
async function reprint(copy, live) {
  const { kind, rel, name, rest } = live;
  const [first, second] = live.exprs;
  const swap = (text, pattern) => text.replace(pattern, `$1${REPRINT}$3`);
  await copy.query("SAVEPOINT pilot_reprint");
  try {
    if (kind === "check") {
      const def = first.endsWith(" NOT VALID") ? first : `${first} NOT VALID`;
      await copy.query(`ALTER TABLE ${rel} ADD CONSTRAINT ${REPRINT} ${def}`);
      const { rows: [row] } = await copy.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = $1::regclass AND conname = '__pilot_reprint'`, [rel]);
      return [first.endsWith(" NOT VALID") ? row.d : row.d.replace(/ NOT VALID$/u, "")];
    }
    if (kind === "default") {
      if (rest.split("|")[3]) return null; // a generated column's expression can't be set again in place
      await copy.query(first ? `ALTER TABLE ${rel} ALTER COLUMN ${name} SET DEFAULT ${first}` : `ALTER TABLE ${rel} ALTER COLUMN ${name} DROP DEFAULT`);
      const { rows: [row] } = await copy.query(`SELECT coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS d FROM pg_attribute a
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = $1::regclass AND quote_ident(a.attname) = $2`, [rel, name]);
      return [row.d];
    }
    if (kind === "index") {
      const pattern = /^(CREATE (?:UNIQUE )?INDEX )(\S+)( ON )/u;
      await copy.query(swap(first, pattern));
      const { rows: [row] } = await copy.query(`SELECT pg_get_indexdef(i.indexrelid) AS d FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = $1::regclass AND c.relname = '__pilot_reprint'`, [rel]);
      return [row.d.replace(/"?__pilot_reprint"?/u, first.match(pattern)[2])];
    }
    if (kind === "trigger") {
      const pattern = /^(CREATE (?:CONSTRAINT )?TRIGGER )(\S+)( )/u;
      await copy.query(swap(first, pattern));
      const { rows: [row] } = await copy.query(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = '__pilot_reprint'`, [rel]);
      return [row.d.replace(/"?__pilot_reprint"?/u, first.match(pattern)[2])];
    }
    if (kind === "policy") {
      const [cmd, permissive] = rest.split("|");
      await copy.query(`CREATE POLICY ${REPRINT} ON ${rel} AS ${permissive === "true" ? "PERMISSIVE" : "RESTRICTIVE"} FOR ${POLICY_COMMAND[cmd]}` +
        `${first ? ` USING (${first})` : ""}${second ? ` WITH CHECK (${second})` : ""}`);
      const { rows: [row] } = await copy.query(`SELECT coalesce(pg_get_expr(polqual, polrelid), '') AS q, coalesce(pg_get_expr(polwithcheck, polrelid), '') AS c
        FROM pg_policy WHERE polrelid = $1::regclass AND polname = '__pilot_reprint'`, [rel]);
      return [row.q, row.c];
    }
    if (kind === "view") {
      await copy.query(`CREATE OR REPLACE VIEW ${rel} AS ${first.replace(/;\s*$/u, "")}`);
      const { rows: [row] } = await copy.query("SELECT pg_get_viewdef($1::regclass) AS d", [rel]);
      return [row.d];
    }
    return null;
  } catch {
    return null;
  } finally {
    await copy.query("ROLLBACK TO SAVEPOINT pilot_reprint");
    await copy.query("RELEASE SAVEPOINT pilot_reprint");
  }
}

/**
 * Keys where the copy's shape is not the live shape (review Q1 A13.6, Q7): missing on either side, any exact field
 * different, or an expression whose live print, parsed by the copy, doesn't print as the copy's own.
 */
export async function shapeDifferences(liveRows, copyRows, copy) {
  const live = new Map(liveRows.map(row => [row.key, row]));
  const held = new Map(copyRows.map(row => [row.key, row]));
  const differ = [];
  const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  await copy.query("SET search_path = ''");
  await copy.query("BEGIN");
  try {
    for (const key of [...new Set([...live.keys(), ...held.keys()])].sort()) {
      const mine = live.get(key), theirs = held.get(key);
      if (!mine || !theirs || mine.kind !== theirs.kind || mine.rest !== theirs.rest) { differ.push(key); continue; }
      if (same(mine.exprs, theirs.exprs)) continue;
      const parsed = await reprint(copy, mine);
      if (!parsed || !same(parsed, theirs.exprs)) differ.push(key);
    }
  } finally {
    await copy.query("ROLLBACK");
    await copy.query("RESET search_path");
  }
  return differ;
}

/**
 * Review A13.5/A13.6 (Q8): the pre-update backup, taken, restored and checked by the updater itself, with no caller
 * input but the folder it goes in. Run after the update lock is held and the apps are stopped:
 *   1. pg_dump -Fc of the live database into a new file it names itself in `backupDir` (takeDump);
 *   2. that same file restored whole into BACKUP_COPY on the same server (pg_restore --exit-on-error
 *      --single-transaction: a dump that is cut short or doesn't restore is refused here);
 *   3. the copy must match the live database row for row, and in its whole structure and security objects, now;
 *   4. what the restore made is recorded for the recovery (recoveryRecord): the copy's row digest and security
 *      objects, the server's roles, and the live database's own grants and settings.
 * Drops the copy. Returns { name, sha256, recovery }. There is no stamp or code to trust: the same process wrote the
 * file, restored it and compared the result. What this can't do is stop the database superuser, whose password the
 * updater needs anyway: whoever holds it can change the live database outright.
 */
export async function checkedBackup(client, { backupDir, databaseUrl, openCopy, tools, toolLimits, limits = LIMITS, when, watch }) {
  if (!backupDir) throw new Error("Pilot update refused: no backup folder (deploy/pilot/update.sh passes --backup-dir)");
  if (!databaseUrl) throw new Error("Pilot update refused: no database address for the pre-update dump");
  if (typeof openCopy !== "function") throw new Error(`Pilot update refused: no way to read the restored backup copy ${BACKUP_COPY}`);
  const options = { tools, limits: toolLimits, application: UPDATE_APPLICATION };
  // Review Q9: a database already under the copy's name is replaced only if it is an earlier copy of ours; checked
  // before the dump, so a refusal costs nothing.
  await dropDisposable(client, BACKUP_COPY);
  // Review Q12: from the write watch's snapshot when there is one; its replication connection is closed once the dump
  // has finished (the snapshot is only needed until pg_dump has taken it).
  let dump;
  try {
    dump = await takeDump(backupDir, databaseUrl, { ...options, when, lockTimeout: limits.lockTimeout, snapshot: watch?.snapshot });
  } finally { await watch?.release(); }
  try {
    await restoreInto(client, BACKUP_COPY, dump.file, databaseUrl, options);
  } catch (error) {
    throw new Error(`Pilot update refused: the pre-update dump ${dump.name} does not restore whole (${error.message})`);
  }
  const { rows: [server] } = await client.query("SELECT system_identifier::text AS id FROM pg_control_system()");
  const other = await openCopy();
  let restored, shape, recovery;
  try {
    await other.query(limitSql(limits));
    const { rows: [copyServer] } = await other.query("SELECT current_database() AS name, system_identifier::text AS id FROM pg_control_system()");
    if (copyServer.name !== BACKUP_COPY || copyServer.id !== server.id) throw new Error(`Pilot update refused: ${BACKUP_COPY} is not on this server`);
    restored = await contentDigest(other);
    const live = await contentDigest(client);
    const differ = [...new Set([...live.keys(), ...restored.keys()])].filter(name => live.get(name) !== restored.get(name));
    if (differ.length) {
      throw new Error(`Pilot update refused: the restored backup does not hold the live data (${differ.slice(0, 5).join(", ")}${differ.length > 5 ? ", ..." : ""})`);
    }
    shape = await shapeDifferences(await shapeRows(client), await shapeRows(other), other);
    if (!shape.length) recovery = await recoveryRecord(client, other, restored);
  } finally { await other.end(); }
  if (shape.length) {
    throw new Error(`Pilot update refused: the restored backup does not have the live database's structure (${shape.slice(0, 5).join(", ")}${shape.length > 5 ? ", ..." : ""})`);
  }
  await client.query(`DROP DATABASE ${BACKUP_COPY}`);
  return { name: dump.name, sha256: dump.sha256, recovery };
}

/** Keys of securitySnapshot that belong to one database's own name (its grants, its per-database settings). */
const DATABASE_OWN = /^(?:database|role-setting):/u;

/**
 * What a restore of the pre-update dump must give (review Q8 A13.5/A13.6, recovery): the restored copy's rows
 * (content: one sha-256 over contentDigest) and its security objects (objects: securitySnapshot as the restore
 * printed them, without the server's roles and the database's own grants and settings), the server's roles,
 * memberships and server-wide role settings (cluster: a restore can't bring those back, so they must not have
 * changed), and the live database's owner, grants and settings (database: put back on the restored copy by hand,
 * since a restore without --create doesn't bring them).
 */
export async function recoveryRecord(live, copy, copyContent) {
  const objects = {}, cluster = {};
  for (const [key, hash] of await securitySnapshot(copy)) {
    if (CLUSTER_WIDE.test(key)) { if (!key.startsWith("role-setting:") || key.endsWith(":*")) cluster[key] = hash; }
    else if (!DATABASE_OWN.test(key)) objects[key] = hash;
  }
  return { content: mapSha256(copyContent ?? await contentDigest(copy)), objects, cluster, database: await databaseSettings(live) };
}

/**
 * Top-level SQL statements, read the way PostgreSQL reads them: comments, quoted strings and identifiers, and
 * dollar-quoted bodies never end a statement or count as one. Each is { start, end, code } where code is the
 * statement with comments taken out and every quoted string or body replaced by ''.
 */
export function splitStatements(sql) {
  const statements = [];
  let start = 0, code = "", i = 0;
  const fail = what => { throw new Error(`unterminated ${what}`); };
  const push = end => { if (code.trim()) statements.push({ start, end, code: code.trim() }); code = ""; };
  while (i < sql.length) {
    const c = sql[i], next = sql[i + 1];
    // A line comment ends at a newline or a carriage return, as PostgreSQL's own reader has it (review Q1 A13.4).
    if (c === "-" && next === "-") { const end = sql.slice(i).search(/[\n\r]/u); code += " "; i = end < 0 ? sql.length : i + end + 1; continue; }
    if (c === "/" && next === "*") {
      let depth = 1; i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) { depth += 1; i += 2; } else if (sql.startsWith("*/", i)) { depth -= 1; i += 2; } else i += 1;
      }
      if (depth) fail("comment");
      code += " "; continue;
    }
    if (c === "'") {
      const escapes = /[eE]/u.test(sql[i - 1] ?? "") && !/[\w$]/u.test(sql[i - 2] ?? "");
      i += 1;
      for (;;) {
        if (i >= sql.length) fail("string");
        if (escapes && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue; } break; }
        i += 1;
      }
      i += 1; code += "''"; continue;
    }
    if (c === "\"") {
      const begin = i; i += 1;
      for (;;) {
        if (i >= sql.length) fail("identifier");
        if (sql[i] === "\"") { if (sql[i + 1] === "\"") { i += 2; continue; } break; }
        i += 1;
      }
      i += 1; code += sql.slice(begin, i); continue;
    }
    if (c === "$" && !/[\w$]/u.test(sql[i - 1] ?? "")) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/u.exec(sql.slice(i, i + 80))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) fail("dollar-quoted body");
        i = end + tag.length; code += "''"; continue;
      }
    }
    if (c === ";") { push(i); i += 1; start = i; continue; }
    code += c; i += 1;
  }
  push(sql.length);
  return statements;
}

const CONTROL = /^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/iu;
const OPENS = /^(?:BEGIN|START\s+TRANSACTION)(?:\s+(?:TRANSACTION|WORK|ISOLATION\s+LEVEL\s+(?:SERIALIZABLE|REPEATABLE\s+READ|READ\s+COMMITTED)|READ\s+(?:WRITE|ONLY)|(?:NOT\s+)?DEFERRABLE)|\s*,)*\s*$/iu;
const CLOSES = /^(?:COMMIT|END)(?:\s+(?:TRANSACTION|WORK))?\s*$/iu;

/**
 * Review A13.4: the transaction one V2 file runs in, left open (its final COMMIT taken off) with its ledger row
 * added, so the checks can run inside it before the caller commits. A file may control its transaction only as
 * exactly one BEGIN as its first statement and one COMMIT as its last; with no transaction control at all it is
 * wrapped in one. Any other arrangement (a COMMIT part-way, a second transaction, savepoints, SQL-standard function
 * bodies whose semicolons can't be read safely here) is refused before anything runs.
 */
export function openTransaction(entry, extra = "") {
  const ledger = `\nINSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('v2',${literal(entry.name)},${literal(entry.sha256)});${extra}\n`;
  let statements;
  try { statements = splitStatements(entry.sql); } catch (error) {
    throw new Error(`Pilot update refused: ${entry.name} can't be read safely (${error.message})`);
  }
  const refuse = () => { throw new Error(`Pilot update refused: ${entry.name} controls its own transaction in a shape the update can't record safely`); };
  if (statements.some(statement => /\bBEGIN\s+ATOMIC\b/iu.test(statement.code))) refuse();
  const control = statements.filter(statement => CONTROL.test(statement.code));
  if (!control.length) return `BEGIN;\n${entry.sql}\n;${ledger}`;
  const [first, last] = [statements[0], statements.at(-1)];
  if (control.length !== 2 || control[0] !== first || control[1] !== last || !OPENS.test(first.code) || !CLOSES.test(last.code)) refuse();
  return `${entry.sql.slice(0, last.start)}${ledger}`;
}

/**
 * The statements one V2 file runs, each exactly as written, without the BEGIN and COMMIT openTransaction allows
 * around it (same shape checks). The update sends them one at a time with the extended protocol, where PostgreSQL
 * itself refuses more than one command per message, so a statement this reader split wrongly can't carry a hidden
 * second command (review Q1 A13.4).
 */
export function migrationStatements(entry) {
  openTransaction(entry);
  const statements = splitStatements(entry.sql);
  const body = statements.length && CONTROL.test(statements[0].code) ? statements.slice(1, -1) : statements;
  return body.map(statement => entry.sql.slice(statement.start, statement.end));
}

/** The whole transaction (openTransaction, committed): what one V2 file and its ledger row amount to. */
export const v2Transaction = (entry, extra = "") => `${openTransaction(entry, extra)}COMMIT;\n`;
const literal = value => `'${String(value).replaceAll("'", "''")}'`;

/**
 * Security objects that belong to the whole PostgreSQL server, not to one database: roles (their powers and
 * passwords), role memberships (the predefined pg_* roles included) and per-role settings. Restoring the database
 * from its dump can't undo a change to them, so the update never allows one, reviewed or not (review Q1).
 */
export const CLUSTER_WIDE = /^(?:role|member|role-setting):/u;

/**
 * Review A13.2/A13.3: every security-relevant object, as key -> hash of what it is now. Routines (definition, owner,
 * grants, security settings), row-security policies, tables, views and sequences (owner, grants, row-security
 * switches, view definitions and options), column grants, schemas, triggers, roles' powers, role memberships,
 * default privileges and this database's grants. graphile-worker's own schema is left to its versioned migrations.
 */
export async function securitySnapshot(client) {
  // Grants as a sorted list, with an unset list read as the owner's defaults (what it means), so a list a dump
  // restores in another order, or leaves unset because it only held the defaults, reads the same.
  const acl = (column, kind, owner) => `coalesce(array_to_string(ARRAY(SELECT x::text FROM unnest(${kind ? `coalesce(${column}, acldefault(${kind}, ${owner}))` : column}) x ORDER BY 1), ','), '')`;
  const user = "n.nspname NOT IN ('pg_catalog', 'information_schema', 'graphile_worker') AND n.nspname NOT LIKE 'pg\\_%'";
  const { rows } = await client.query(`
    SELECT 'function:' || p.oid::regprocedure::text AS key,
      (pg_get_functiondef(p.oid) || '|' || p.proowner::regrole::text || '|' || ${acl("p.proacl", "'f'", "p.proowner")} || '|' ||
          p.prosecdef::text || '|' || coalesce(p.proconfig::text, '')) AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${user} AND p.prokind IN ('f', 'p')
    UNION ALL
    SELECT 'policy:' || c.oid::regclass::text || '.' || pol.polname,
      (coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ||
          '|' || pol.polcmd::text || '|' || pol.polpermissive::text || '|' ||
          array_to_string(ARRAY(SELECT r::regrole::text FROM unnest(pol.polroles) r ORDER BY 1), ','))
    FROM pg_policy pol JOIN pg_class c ON c.oid = pol.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
    UNION ALL
    SELECT 'relation:' || c.oid::regclass::text,
      (c.relkind::text || '|' || c.relowner::regrole::text || '|' || ${acl("c.relacl", "CASE WHEN c.relkind = 'S' THEN 's'::\"char\" ELSE 'r'::\"char\" END", "c.relowner")} || '|' ||
          c.relrowsecurity::text || c.relforcerowsecurity::text || '|' || coalesce(c.reloptions::text, '') || '|' ||
          CASE WHEN c.relkind IN ('v', 'm') THEN coalesce(pg_get_viewdef(c.oid), '') ELSE '' END)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION ALL
    SELECT 'column:' || c.oid::regclass::text || '.' || a.attname, (${acl("a.attacl")})
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${user} AND a.attacl IS NOT NULL AND NOT a.attisdropped
    UNION ALL
    SELECT 'schema:' || n.nspname, (n.nspowner::regrole::text || '|' || ${acl("n.nspacl", "'n'", "n.nspowner")}) FROM pg_namespace n WHERE ${user}
    UNION ALL
    SELECT 'trigger:' || c.oid::regclass::text || '.' || t.tgname, (pg_get_triggerdef(t.oid) || '|' || t.tgenabled::text)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND NOT t.tgisinternal
    UNION ALL
    SELECT 'role:' || r.rolname, (concat_ws('|', r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
      r.rolreplication, r.rolbypassrls, r.rolconnlimit, coalesce(r.rolpassword, ''), coalesce(r.rolvaliduntil::text, '')))
    FROM pg_authid r WHERE r.rolname NOT LIKE 'pg\\_%'
    UNION ALL
    SELECT 'member:' || m.roleid::regrole::text || '>' || m.member::regrole::text || ' by ' || m.grantor::regrole::text,
      (concat_ws('|', m.admin_option, m.inherit_option, m.set_option))
    FROM pg_auth_members m
    UNION ALL
    SELECT 'role-setting:' || coalesce(nullif(s.setrole, 0)::regrole::text, '*') || ':' || coalesce(d.datname, '*'), (s.setconfig::text)
    FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase
    UNION ALL
    SELECT 'default-acl:' || d.defaclrole::regrole::text || ':' || coalesce(d.defaclnamespace::regnamespace::text, '*') || ':' || d.defaclobjtype::text,
      (${acl("d.defaclacl")}) FROM pg_default_acl d
    UNION ALL
    SELECT 'database:' || d.datname, (${acl("d.datacl", "'d'", "d.datdba")}) FROM pg_database d WHERE d.datname = current_database()`);
  return keyed(rows, md5Of);
}

/**
 * key -> value, refusing two rows with one key (review Q7): a Map keeps only the last, so a second object under the
 * same key (a second grant of one membership by another grantor, say) would hide a change to the first.
 */
function keyed(rows, value) {
  const map = new Map();
  for (const row of rows) {
    if (map.has(row.key)) throw new Error(`Pilot update refused: two security objects share the key ${row.key}, so a change to one could hide behind the other`);
    map.set(row.key, value(row.body));
  }
  return map;
}

const md5Of = text => createHash("md5").update(String(text)).digest("hex");

/** Every difference between two snapshots, both ways: { key, hash } where hash is the new value (null = removed). */
export function securityChanges(before, after) {
  const changes = [];
  for (const [key, hash] of after) if (before.get(key) !== hash) changes.push({ key, hash });
  for (const key of before.keys()) if (!after.has(key)) changes.push({ key, hash: null });
  return changes.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * The reviewed list (tools/v2/pilot-security-changes.json): for a V2 file, by name and exact sha-256, each security
 * object it may add, change or remove, with the hash that object must have afterwards (null when it is removed).
 */
export function loadSecurityAllowlist(url = new URL("./pilot-security-changes.json", import.meta.url)) {
  return JSON.parse(readFileSync(url, "utf8")).migrations ?? {};
}

/**
 * The changes one migration made that its reviewed entry doesn't name with exactly that result, plus every change to
 * a server-wide object (CLUSTER_WIDE), which no review can allow.
 */
export function unreviewedChanges(changes, reviewed = {}) {
  return changes.filter(({ key, hash }) => CLUSTER_WIDE.test(key) || !Object.hasOwn(reviewed, key) || reviewed[key] !== hash);
}

/**
 * Firm separation, read only (review A13.3), on top of the security comparison. cross: the cross-firm probe
 * (firm-lock/cross-firm-probe.mjs, reviews Q1/Q7/Q8 A13.3): every job traces to an owning firm (imported jobs through
 * their import chain), and through the runtime login, bound to each firm in turn as the app binds a request, no
 * firm can read, change or remove another firm's rows; once a baseline is recorded in this session
 * (firmSeparationBaseline), no row may trace to another firm than before and no firm that could be probed may stop
 * being probed. It needs an open transaction or opens its own, and leaves nothing behind. crossPending: the same for
 * tables a firm-lock pending slice still names (compared, not required empty). coverage: firms, firms bound, jobs with
 * no owning firm. locks: the plan-to-10 guard's job-bound firm locks (tools/v2/firm-lock/guard.mjs firmLockFailures:
 * every job-bound table the runtime login can touch has a working v2_practice_firm lock); must always be empty.
 * structural: tenant tables an app login can touch without forced row security, table grants to PUBLIC in the app
 * schemas, app logins above row security; an update may add none (newFirmProblems), whatever the database already
 * had.
 */
export async function firmSeparationProblems(client) {
  return assemble(client, await crossFirmProblems(client));
}

async function assemble(client, probe) {
  const locks = (await firmLockFailures(client)).map(row => `${row.relation}: ${row.problems.join("; ")}`);
  const logins = Object.values(pilotLogins).filter(role => role !== "jobguard_v2_admin");
  const { rows } = await client.query(`
    SELECT c.oid::regclass::text || ': tenant table an app login can use without forced row security' AS problem
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('app', 'control_plane', 'identity') AND c.relkind IN ('r', 'p')
      AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT FROM unnest($1::text[]) l(role) WHERE has_table_privilege(l.role, c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
    UNION ALL
    SELECT c.oid::regclass::text || ': PUBLIC has ' || x.privilege_type
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) x
    WHERE n.nspname IN ('app', 'control_plane', 'identity') AND x.grantee = 0
    UNION ALL
    SELECT r.rolname || ': login above row security' FROM pg_roles r
    WHERE r.rolname = ANY($1::text[]) AND (r.rolsuper OR r.rolbypassrls)
    ORDER BY 1`, [logins]);
  // Every structural finding, not the first so many (review Q9 A13.3): one row per table, grant or login at most, so
  // bounded by the catalog; only the messages shown are capped (shown()).
  return { locks, structural: rows.map(row => row.problem), cross: probe.problems, crossPending: probe.pending,
    pendingTotal: probe.totals.pending, coverage: probe.coverage };
}

/**
 * firmSeparationProblems before the update, outside any transaction, also recording the probe's baseline for the
 * rest of this session (review Q8: later checks compare ownership with it row by row and firm by firm).
 */
export async function firmSeparationBaseline(client) {
  return assemble(client, await recordProbeBaseline(client));
}

/**
 * What firm separation lost since `baseline` (firmSeparationBaseline, recorded earlier in this same session). The
 * probe itself refuses rows whose owner changed or was lost and firms no longer probed (by identity, review Q8).
 */
export async function newFirmProblems(client, baseline) {
  const now = await firmSeparationProblems(client);
  return separationLost(now, baseline);
}

/**
 * Findings in `now` (firmSeparationProblems) that `had` didn't have: every lock and cross-firm finding, and structural
 * and pending ones not already there (review Q9: compared in full, including how many pending findings there were).
 */
export function separationLost(now, had) {
  const known = new Set([...(had.structural ?? []), ...(had.crossPending ?? had.pending ?? [])]);
  const lost = [...now.locks, ...now.structural.filter(problem => !known.has(problem)), ...now.cross,
    ...now.crossPending.filter(problem => !known.has(problem))];
  if ((now.pendingTotal ?? 0) > (had.pendingTotal ?? 0)) lost.push(`cross-firm probe: ${now.pendingTotal} pending finding(s), ${had.pendingTotal ?? 0} before`);
  return lost;
}

/** At most 40 messages for an error, then how many there were in all (review Q9: the check itself is never capped). */
export const shown = problems => (problems.length > 40 ? [...problems.slice(0, 40), `... ${problems.length} in all`] : problems).join(" | ");

/**
 * Review A13.7: graphile-worker's own migrations, tracked apart from the V2 list. Its library knows its latest
 * migration; the database records which ran. Behind means the queue schema step must run, and is checked again after.
 */
export async function graphileStatus(client) {
  const { migrations } = (await import("../../apps/api/node_modules/graphile-worker/dist/generated/sql.js")).default;
  const latest = Math.max(...Object.keys(migrations).map(file => Number.parseInt(file.slice(0, 6), 10)));
  const { rows: [table] } = await client.query("SELECT to_regclass('graphile_worker.migrations') IS NOT NULL AS present");
  const applied = table.present ? (await client.query("SELECT max(id)::int AS id FROM graphile_worker.migrations")).rows[0].id : null;
  return { latest, applied, ready: applied === latest };
}

async function queueCanCreate(client) {
  return (await client.query("SELECT has_database_privilege('jobguard_v2_queue', current_database(), 'CREATE') AS allowed")).rows[0].allowed;
}

async function takeLock(client, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await client.query(`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS held`)).rows[0].held) return;
    if (Date.now() >= deadline) throw new Error("Pilot update refused: another bootstrap or update holds the database lock");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/**
 * Refuses shared-runner migrations that aren't the same file as a new V2 entry (review A13.9). V2 migrations patch
 * shared routines (2001's fences, 2276/2343's pilot sign-in checks, firm locks), and a fresh shared definition would
 * silently replace them. The bootstrap and every rehearsal start re-run the whole V2 list to cover that; a live pilot
 * doesn't. Names the shared routines each one defines that V2 migrations also touch.
 */
export function refuseSharedMigrations(pending, plan) {
  const v2 = plan.filter(entry => entry.kind === "v2");
  const twin = entry => v2.some(other => other.name === entry.name && other.sha256 === entry.sha256);
  const shared = pending.filter(entry => entry.kind === "common" && !twin(entry));
  if (!shared.length) return;
  const v2Text = v2.map(entry => entry.sql.toLowerCase()).join("\n");
  const details = shared.map(entry => {
    const clashes = [...definedObjects(entry.sql)].filter(object => v2Text.includes(object.split(":")[1].split(".").at(-1)));
    return clashes.length ? `${entry.name} (redefines ${clashes.join(", ")}, which V2 migrations patch)` : entry.name;
  });
  throw new Error(`Pilot update refused: new shared-schema migrations ${details.join("; ")}. They could undo V2 firm locks and pilot checks; this release needs a reviewed procedure, not the update`);
}

/**
 * @param {{ graphileUrl: string }} targets  from pilotSettings
 * @param {{ backupDir: string, databaseUrl: string, openCopy: () => Promise<{ query: Function, end: Function }>,
 *   plan?: Awaited<ReturnType<typeof pilotMigrationPlan>>, allowlist?: Record<string, { sha256: string, objects: Record<string, string | null> }>,
 *   tools?: { pgDump?: string, pgRestore?: string } }} options
 *   backupDir: where the pre-update dump goes (deploy/pilot/backups); databaseUrl: the admin login's address of the
 *   live database, for pg_dump and pg_restore; openCopy connects the admin login to BACKUP_COPY on the same server.
 * @returns {Promise<string[]>} the migrations applied ("kind:name"), empty when the database was already current
 */
export async function updatePilot(client, targets, { backupDir, databaseUrl, openCopy, openLive, openReplication, plan, allowlist, tools, toolLimits, limits = LIMITS, onBackup, queueUrl: queueAt, queueRole = "jobguard_v2_queue" } = {}, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) throw new Error(`Pilot update requires JOBGUARD_ENV=${PILOT_ENV}`);
  if (!backupDir) throw new Error("Pilot update refused: no backup folder (deploy/pilot/update.sh passes --backup-dir)");
  if (!databaseUrl) throw new Error("Pilot update refused: no database address for the pre-update dump");
  // Review Q12: a second connection to the live database, for when this one is lost (reading back an insert whose
  // outcome is unknown, lifting the freeze), and the replication connection that starts the write watch.
  const connectLive = openLive ?? (() => connectTo(databaseUrl, limits));
  const connectReplication = openReplication ?? (() => connectTo(databaseUrl, limits, { replication: "database" }));
  await client.query(limitSql(limits)); // before any check reads the database (review Q1 A13.8)
  const { rows: [{ pid: ownPid }] } = await client.query("SELECT pg_backend_pid() AS pid");
  await takeLock(client, limits.lockWaitMs);
  let frozen = false, holding = false, failure, watch;
  try {
    const { rows: [target] } = await client.query("SELECT current_database() AS name");
    if (target.name !== database) throw new Error(`Pilot update requires ${database}`);
    if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update refused: this database is not marked pilot");
    const { rows: [present] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS ledger, to_regclass($2) IS NOT NULL AS state", [LEDGER, UPDATE_STATE]);
    if (!present.ledger) throw new Error("Pilot update refused: no migration ledger (bootstrapped before PH-3)");
    // A13.12: an updater killed between GRANT and REVOKE leaves the queue login able to create schemas. Put it back
    // first, whatever else holds the update (taking a power away is always safe).
    if (await queueCanCreate(client)) {
      await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`);
      console.warn("Pilot update: the queue login still had CREATE from an interrupted update; revoked");
    }
    // A database bootstrapped by the first PH-3 has the ledger but no update state yet (review Q1): no update can
    // have run under the hold, so there is nothing to hold; the state is added once the backup is checked, below.
    if (present.state) {
      const { rows: [held] } = await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
      if (held.blocked) {
        throw new Error(`Pilot update refused: an earlier ${held.blocked}. Keep the apps stopped and run the recovery (deploy/pilot/recover.sh, runbook section 5) first`);
      }
    }
    const releasePlan = plan ?? await pilotMigrationPlan();
    const pending = pendingMigrations((await client.query(`SELECT kind,name,sha256 FROM ${LEDGER}`)).rows, releasePlan);
    const reviewed = allowlist ?? loadSecurityAllowlist();
    for (const entry of pending.filter(e => e.kind === "v2")) {
      const review = reviewed[entry.name];
      if (review && review.sha256 !== entry.sha256) {
        throw new Error(`Pilot update refused: the reviewed security changes for ${entry.name} were for different file contents`);
      }
    }
    for (const entry of pending.filter(e => e.kind === "v2")) openTransaction(entry); // every shape is refused before anything runs
    // Review Q9 A13.6: from here no app login can connect (only this superuser), so nothing can be committed after the
    // dump below that a recovery would take away. Lifted only when the update is done, or nothing needed doing, or it
    // refused before changing anything; a failed update keeps it until the recovery has finished.
    frozen = true; // set first (review Q11): a freeze that stops part-way is lifted again below
    await freezeWrites(client, database);
    // Review Q12 A13.6: what the freeze can't keep out (the updater's own superuser login, used by anyone else) is
    // watched instead: this session's commits are marked as the update's own, and the write watch starts from the
    // snapshot the dump is taken from, so a recovery can see any other commit after the dump (pilot-backup.mjs).
    await markOwnWrites(client);
    watch = await startWriteWatch(client, connectReplication);
    // A13.5/A13.6/A13.8 (Q8): the backup is taken, restored and checked here, now the lock is held, against the live
    // data as it is now.
    const backup = await checkedBackup(client, { backupDir, databaseUrl, openCopy, tools, toolLimits, limits, watch });
    onBackup?.(backup.name);
    if (!present.state) {
      await createUpdateState(client);
      console.warn("Pilot update: added the update state and the apps' start gate (bootstrapped before they existed)");
    }
    const queue = await graphileStatus(client);
    const baseline = await firmSeparationBaseline(client);
    if (baseline.locks.length) throw new Error(`Pilot update refused: the firm-lock guard fails on the current database: ${baseline.locks.join(" | ")}`);
    if (baseline.cross.length) throw new Error(`Pilot update refused: one firm can reach another's rows on the current database: ${baseline.cross.join(" | ")}`);
    if (!pending.length && queue.ready) return [];

    const release = sha256(releasePlan.map(entry => `${keyOf(entry)}:${entry.sha256}`).join("\n"));
    // The row names the dump and what restoring it must give, so the recovery takes only this file (review Q8).
    // What the recovery must find on the restored database besides the recorded rows and objects (review Q9 A13.3): no
    // structural or pending firm-separation finding the database didn't already have now.
    const separation = { structural: baseline.structural, pending: baseline.crossPending, pendingTotal: baseline.pendingTotal };
    let run;
    try {
      ({ rows: [run] } = await client.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, backup_file, recovery, state)
        VALUES ($1,$2,$3,$4,'running') RETURNING id`, [release, backup.sha256, backup.name,
        // Review Q13: where the write watch starts, so the recovery can require the same, unconsumed watch.
        JSON.stringify({ ...backup.recovery, separation, watch: { from: watch.consistentPoint } })]));
    } catch (error) {
      // Review Q11/Q12: an insert that failed is read back. On this connection if it still answers (then the insert
      // was rolled back for certain); if it was lost, on a new one, only after this session is confirmed ended (so an
      // insert still running can't commit after the read). The row there: it holds the apps and the freeze stays for
      // the recovery. Not there: nothing changed and the freeze is lifted below. No answer at all: the freeze stays,
      // and the recovery command either recovers (the row is there) or only lifts the freeze (it isn't).
      holding = await runningRowWritten(client, backup.name, { connectLive, ownPid }).catch(() => true);
      if (holding) throw new Error(`${error.message}. Whether the update's "running" row was written could not be ruled out, so the write freeze stays: run deploy/pilot/recover.sh (it recovers if the row is there, or only lifts the freeze if not)`);
      throw error;
    }
    holding = true;
    try {
      // A new V2 file in packages/db/migrations is also on the shared runner's list (pendingMigrations checked it is the
      // same file): record it there too, in the same transaction, as the shared runner would have.
      const commonAlso = new Set(pending.filter(entry => entry.kind === "common").map(entry => entry.name));
      for (const entry of pending.filter(e => e.kind === "v2")) {
        const twin = commonAlso.delete(entry.name)
          ? `\nINSERT INTO ${LEDGER}(kind,name,sha256) VALUES ('common',${literal(entry.name)},${literal(entry.sha256)});` +
            `\nINSERT INTO public.jobguard_schema_migration(migration_name) VALUES (${literal(entry.name)}) ON CONFLICT DO NOTHING;`
          : "";
        await applyChecked(client, entry, twin, reviewed[entry.name]?.objects ?? {}, baseline);
      }
      if (commonAlso.size) throw new Error(`Pilot update refused: ${[...commonAlso].join(", ")} pending on the shared list without its V2 entry`);
      // graphile-worker's own tables (A13.7): run whenever its migrations are behind, then require them complete.
      if (!queue.ready) {
        const { runMigrations } = await import("../../apps/api/node_modules/graphile-worker/dist/index.js");
        await client.query(`GRANT CREATE ON DATABASE "${database}" TO jobguard_v2_queue`);
        // Review Q7 A13.8: graphile-worker gets a pool the update made, so its connecting is bounded too (a server
        // that never answers fails after limits.connectMs instead of waiting for ever), and the pool is closed after.
        const { Pool } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
        // Review Q9: the queue login can't connect during the write freeze, so the update's own superuser login runs
        // graphile-worker's migrations as that role (role= at connection start), and what they make is the queue's.
        // Review Q12: each connection first marks its commits as the update's own (write watch), then takes the role
        // (a role set at connection start couldn't mark them: that needs the superuser).
        const queueUrl = new URL(withLimits(queueAt ?? databaseUrl, limits)); // queueAt: tests only (main never passes it)
        const pgPool = new Pool({ connectionString: queueUrl.href, max: 1, connectionTimeoutMillis: limits.connectMs });
        pgPool.on("error", () => undefined);
        // Review BA29: a connection reaches graphile-worker only once its origin and role are set and checked; any
        // failure ends that connection and fails the migrations (never run as the superuser, never unmarked).
        const setUp = new WeakSet();
        const poolConnect = pgPool.connect.bind(pgPool);
        const queueConnection = async () => {
          const queue = await poolConnect();
          if (setUp.has(queue)) return queue;
          try {
            await queue.query("SELECT pg_replication_origin_create($1) WHERE NOT EXISTS (SELECT 1 FROM pg_replication_origin WHERE roname = $1)", [UPDATE_ORIGINS.queue]);
            await queue.query("SELECT pg_replication_origin_session_setup($1)", [UPDATE_ORIGINS.queue]);
            // Read while still the superuser: the queue role may not call the origin functions.
            const { rows: [mark] } = await queue.query("SELECT pg_replication_origin_session_is_setup() AS marked");
            if (!mark.marked) throw new Error("its commits are not marked as the update's own");
            await queue.query(`SET ROLE ${quoteIdent(queueRole)}`);
            const { rows: [now] } = await queue.query("SELECT current_user AS role");
            if (now.role !== queueRole) throw new Error(`it runs as ${now.role}`);
          } catch (error) {
            queue.release(error);
            throw new Error(`Pilot update: the queue connection could not take the queue role and the update's mark (${error.message}), so graphile-worker's migrations did not run`);
          }
          setUp.add(queue);
          return queue;
        };
        pgPool.connect = callback => {
          const ready = queueConnection();
          if (typeof callback !== "function") return ready;
          ready.then(queue => callback(undefined, queue, error => queue.release(error)), error => callback(error));
          return undefined;
        };
        try { await runMigrations({ pgPool }); }
        finally {
          await pgPool.end().catch(() => undefined);
          await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`);
        }
        const after = await graphileStatus(client);
        if (!after.ready) throw new Error(`Pilot update: the queue schema is at ${after.applied}, not ${after.latest}`);
      }
      if (await queueCanCreate(client)) throw new Error("Pilot update: the queue login kept CREATE on the database");
      if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update: the pilot marker changed");
      await client.query("BEGIN");
      const problems = await newFirmProblems(client, baseline).finally(() => client.query("ROLLBACK"));
      if (problems.length) throw new Error(`Pilot update: firm-separation check failed: ${shown(problems)}`);
      await client.query(`UPDATE ${UPDATE_STATE} SET state = 'done', finished_at = clock_timestamp() WHERE id = $1`, [run.id]);
      holding = false;
      return pending.map(keyOf);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`UPDATE ${UPDATE_STATE} SET state = 'failed', detail = $2, finished_at = clock_timestamp() WHERE id = $1`,
        [run.id, String(error.message).slice(0, 2000)]).catch(() => undefined);
      throw new Error(`${error.message}. The update is marked failed: keep the apps stopped and run the recovery (deploy/pilot/recover.sh, runbook section 5)`);
    }
  } catch (error) { failure = error; throw error; } finally {
    await watch?.release(); // its replication connection, if a refusal came before the dump closed it
    // Review Q11: lifting the freeze must work, or the update fails saying so (app logins would stay out); running
    // deploy/pilot/update.sh again lifts it (with nothing to apply it freezes, checks and lifts).
    // Review Q12: when this connection was lost, the freeze is lifted over a new one (after this session is confirmed
    // ended), and the write watch, which watched nothing a recovery needs, is dropped with it.
    if (frozen && !holding) {
      try { await liftFreeze(client, { connectLive, ownPid }); } catch (error) {
        // eslint-disable-next-line no-unsafe-finally
        throw new Error(`${failure ? `${failure.message}. Then ` : ""}Pilot update: the write freeze could not be lifted (${error.message}): app logins are still kept out; run deploy/pilot/recover.sh (with no update holding, it only lifts the freeze)`);
      }
    }
    await unmarkOwnWrites(client).catch(() => undefined);
    await client.query(`SELECT pg_advisory_unlock(${LOCK_KEY})`).catch(() => undefined);
    await client.query("RESET lock_timeout; RESET statement_timeout").catch(() => undefined);
  }
}

/** A new connection with the update's limits and name (replication: "database" for the write watch). */
async function connectTo(connectionString, limits, extra = {}) {
  const { Client } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const other = new Client({ connectionString: withLimits(connectionString, limits), connectionTimeoutMillis: limits.connectMs, ...extra });
  other.on("error", () => undefined);
  await other.connect();
  return other;
}

/**
 * Review Q12: a second connection to the live database once the update's own may be lost. The update's own session
 * (ownPid) is ended first and confirmed gone, so nothing it was still running can commit after what is read or
 * changed here.
 */
async function replacingSession(connectLive, ownPid, waitMs = 10_000) {
  const other = await connectLive();
  try {
    await other.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1", [ownPid]);
    for (const deadline = Date.now() + waitMs; ;) {
      const { rows: [left] } = await other.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1", [ownPid]);
      if (!left.n) return other;
      if (Date.now() >= deadline) throw new Error(`the update's lost session ${ownPid} did not end`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch (error) { await other.end().catch(() => undefined); throw error; }
}

/** Whether the "running" row for this dump is in the update state (see the insert above). Rejects when it can't tell. */
async function runningRowWritten(client, backupFile, { connectLive, ownPid }) {
  const sql = `SELECT id FROM ${UPDATE_STATE} WHERE backup_file = $1 AND state = 'running'`;
  try { return (await client.query(sql, [backupFile])).rows.length > 0; } catch { /* this connection is lost */ }
  const other = await replacingSession(connectLive, ownPid);
  try { return (await other.query(sql, [backupFile])).rows.length > 0; } finally { await other.end().catch(() => undefined); }
}

/** Lifts the freeze and drops the write watch, on this connection or, if it is lost, on a replacing one. */
async function liftFreeze(client, { connectLive, ownPid }) {
  let on = client, other;
  try { await client.query("SELECT 1"); } catch { on = other = await replacingSession(connectLive, ownPid); }
  try {
    await openWrites(on, database);
    await dropWriteWatch(on).catch(error => console.warn(`Pilot update: the write watch ${WRITE_WATCH} could not be dropped (${error.message}); the next update drops it, and max_slot_wal_keep_size caps what it keeps`));
  } finally { await other?.end().catch(() => undefined); }
}

/**
 * One V2 file: in one transaction, its statements one by one (migrationStatements), then its ledger row; still
 * inside it, the security comparison and the firm-separation checks run; only if both pass does it commit. Anything
 * else rolls the whole file back. After every statement the transaction must still be the one that began here
 * (same transaction id), so a commit the reader missed is caught at once and the update stops, marked failed.
 */
async function applyChecked(client, entry, twin, reviewed, baseline) {
  const statements = migrationStatements(entry);
  const before = await securitySnapshot(client);
  await client.query("BEGIN");
  const xact = async () => (await client.query("SELECT pg_current_xact_id()::text AS id")).rows[0].id;
  const id = await xact();
  for (const text of statements) {
    await client.query({ text, queryMode: "extended" });
    if (await xact() !== id) throw new Error(`Pilot update: ${entry.name} ended its transaction part-way (a statement committed)`);
  }
  await client.query(`INSERT INTO ${LEDGER}(kind,name,sha256) VALUES ($1,$2,$3)`, ["v2", entry.name, entry.sha256]);
  if (twin) await client.query({ text: twin, queryMode: "simple" });
  // Proves the transaction is still open (a SAVEPOINT outside one is an error), so nothing has committed yet.
  await client.query("SAVEPOINT pilot_update_checks; RELEASE SAVEPOINT pilot_update_checks");
  if (await xact() !== id) throw new Error(`Pilot update: ${entry.name} ended its transaction part-way (a statement committed)`);
  const unreviewed = unreviewedChanges(securityChanges(before, await securitySnapshot(client)), reviewed);
  if (unreviewed.length) {
    throw new Error(`Pilot update refused: ${entry.name} changes security objects nobody reviewed for it (role, membership and role-setting changes are never allowed here: restoring the database can't undo them): ${unreviewed.map(({ key, hash }) => `${key} -> ${hash ?? "removed"}`).join(", ")} (rolled back; add them to tools/v2/pilot-security-changes.json under its sha-256 only after review)`);
  }
  const problems = await newFirmProblems(client, baseline);
  if (problems.length) throw new Error(`Pilot update refused: ${entry.name} breaks firm separation: ${shown(problems)} (rolled back)`);
  await client.query("COMMIT");
}

async function main() {
  const settings = pilotSettings(process.env);
  const [expectedSystemId, flag, backupDir] = process.argv.slice(2);
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot update requires the PostgreSQL server identity");
  if (flag !== "--backup-dir" || !backupDir) throw new Error("Pilot update requires --backup-dir <folder for the pre-update dump>");
  const { Pool, Client } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: withLimits(settings.migrationUrl), max: 1, connectionTimeoutMillis: LIMITS.connectMs });
  const copyUrl = new URL(withLimits(settings.migrationUrl));
  copyUrl.pathname = `/${BACKUP_COPY}`;
  const openCopy = async () => {
    const other = new Client({ connectionString: copyUrl.href, connectionTimeoutMillis: LIMITS.connectMs });
    await other.connect();
    return other;
  };
  const client = await pool.connect();
  try {
    await assertPostgresTarget(client, expectedSystemId, false);
    const applied = await updatePilot(client, settings, { backupDir, databaseUrl: settings.migrationUrl, openCopy,
      onBackup: name => console.log(`pre-update dump taken, restored whole and checked: ${name}`) });
    console.log(applied.length ? `V2 pilot updated: ${applied.join(", ")}` : "V2 pilot already current: nothing applied");
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
