// PH-3: the update route for a live pilot database (runbook section 5, "Updates").
//
// The pilot bootstrap (pilot-bootstrap.mjs) runs once and refuses a marked database, so after the first deploy no
// migration could reach the pilot. This is the only other way in, and it is narrow:
// - only a database carrying the immutable "pilot" marker, the migration ledger and the update state the bootstrap
//   wrote, and only when no earlier update was left unfinished or failed (that needs the backup restored first);
// - only with a fresh pg_dump of that database that deploy/pilot/update.sh has already restored, whole, into a
//   separate copy on the same server: the copy must carry that dump's checksum and hold exactly the live data;
// - every migration already applied must still be in this release, byte for byte (sha-256), or nothing runs;
// - it applies only the migrations the ledger doesn't have, and only when they come after everything applied, in
//   register order (the shared runner's list, then the V2 closed list, then the late V2 list by number);
// - each new V2 file runs in one transaction with its ledger row, and that transaction commits only after the
//   security comparison (every routine, policy, table, grant, role and membership; only the changes reviewed for
//   that exact file in pilot-security-changes.json may differ) and the firm-separation checks pass inside it;
// - it never seeds, never writes a firm, user, job or money row itself, never touches the marker; with nothing new
//   it changes nothing, so running it twice is safe.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { database } from "./settings.mjs";
import { assertPostgresTarget } from "./local-targets.mjs";
import { LISTED_V2_MIGRATIONS, definedObjects } from "./migration-order.mjs";
import { PILOT_ENV, deploymentMode, pilotLogins, pilotSettings } from "./pilot-bootstrap.mjs";
import { LEDGER, UPDATE_BLOCKED, UPDATE_STATE, keyOf, pilotMigrationPlan, sha256 } from "./pilot-ledger.mjs";
import { firmLockFailures } from "./firm-lock/guard.mjs";

export { LEDGER, pilotMigrationPlan, recordPilotLedger } from "./pilot-ledger.mjs";
/** The copy update.sh restores the pre-update dump into, on the same server, before the update runs. */
export const BACKUP_COPY = "jobguard_v2_update_check";
const LOCK_KEY = "hashtext('jobguard_v2_local_bootstrap')";
const BACKUP_MAX_AGE_MS = 6 * 3600_000;
// Bounds (review A13.8): nothing may wait for ever once the apps are stopped.
const LIMITS = Object.freeze({ lockWaitMs: 60_000, lockTimeout: "30s", statementTimeout: "15min" });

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
 * The dump file's own checks: a pg_dump custom-format file of jobguard_v2_local, written in the last 6 hours.
 * Returns its sha-256. The proof that it is whole and current is the restored copy (verifyBackupCopy).
 */
export function checkBackupFile(path, now = Date.now(), maxAgeMs = BACKUP_MAX_AGE_MS) {
  if (!path) throw new Error("Pilot update refused: no backup (pass --backup <pg_dump file>)");
  let stat;
  try { stat = statSync(path); } catch { throw new Error("Pilot update refused: the backup file does not exist"); }
  if (!stat.isFile() || stat.size < 64) throw new Error("Pilot update refused: the backup is not a pg_dump file");
  if (stat.mtimeMs > now + 60_000 || now - stat.mtimeMs > maxAgeMs) throw new Error("Pilot update refused: the backup is older than 6 hours");
  const head = Buffer.alloc(Math.min(stat.size, 4096));
  const fd = openSync(path, "r");
  try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  if (head.subarray(0, 5).toString("latin1") !== "PGDMP" || !head.includes(Buffer.from(database))) {
    throw new Error(`Pilot update refused: the backup is not a pg_dump -Fc of ${database}`);
  }
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The stamp update.sh writes on the restored copy (COMMENT ON DATABASE), binding it to one dump of one server. */
export const copyStamp = ({ sha, systemId, taken }) => `pilot pre-update copy of ${database} sha256=${sha} sysid=${systemId} taken=${taken}`;
const STAMP = new RegExp(`^pilot pre-update copy of ${database} sha256=([0-9a-f]{64}) sysid=(\\d+) taken=(\\S+)$`, "u");

/**
 * Every table's rows and every sequence's position in a database, as one digest each. Read by the admin login,
 * which reads every row whatever the row security.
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
      : `SELECT count(*)::text || '/' || md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS d FROM ONLY ${name} t`;
    digest.set(name, (await client.query(sql)).rows[0].d);
  }
  return digest;
}

/**
 * Review A13.5/A13.6: the backup counts only when update.sh has restored it, whole (pg_restore --exit-on-error
 * --single-transaction), into BACKUP_COPY on this same server, and stamped the copy with the dump's checksum, the
 * server identity and when the dump was taken. Run after the update lock is held: the copy must match the live
 * database row for row now, so a dump of another server, an old dump or a cut-short one is refused. Drops the copy.
 */
export async function verifyBackupCopy(client, openCopy, { sha, now = Date.now(), maxAgeMs = BACKUP_MAX_AGE_MS }) {
  const { rows: [copy] } = await client.query("SELECT shobj_description(oid, 'pg_database') AS stamp FROM pg_database WHERE datname = $1", [BACKUP_COPY]);
  if (!copy) throw new Error(`Pilot update refused: the backup has not been restored into ${BACKUP_COPY} (deploy/pilot/update.sh does this)`);
  const stamp = STAMP.exec(copy.stamp ?? "");
  if (!stamp) throw new Error(`Pilot update refused: ${BACKUP_COPY} carries no backup stamp`);
  const { rows: [server] } = await client.query("SELECT system_identifier::text AS id FROM pg_control_system()");
  if (stamp[1] !== sha) throw new Error(`Pilot update refused: ${BACKUP_COPY} was restored from a different file than the backup given`);
  if (stamp[2] !== server.id) throw new Error("Pilot update refused: the backup was taken on a different PostgreSQL server");
  const taken = Date.parse(stamp[3]);
  if (!Number.isFinite(taken) || taken > now + 60_000 || now - taken > maxAgeMs) throw new Error("Pilot update refused: the backup is older than 6 hours");
  const other = await openCopy();
  let restored;
  try {
    const { rows: [copyServer] } = await other.query("SELECT current_database() AS name, system_identifier::text AS id FROM pg_control_system()");
    if (copyServer.name !== BACKUP_COPY || copyServer.id !== server.id) throw new Error(`Pilot update refused: ${BACKUP_COPY} is not on this server`);
    restored = await contentDigest(other);
  } finally { await other.end(); }
  const live = await contentDigest(client);
  const differ = [...new Set([...live.keys(), ...restored.keys()])].filter(name => live.get(name) !== restored.get(name));
  if (differ.length) {
    throw new Error(`Pilot update refused: the restored backup does not hold the live data (${differ.slice(0, 5).join(", ")}${differ.length > 5 ? ", ..." : ""}); take a new one`);
  }
  await client.query(`DROP DATABASE ${BACKUP_COPY}`);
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
    if (c === "-" && next === "-") { const end = sql.indexOf("\n", i); code += " "; i = end < 0 ? sql.length : end + 1; continue; }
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

/** The whole transaction (openTransaction, committed): what one V2 file and its ledger row amount to. */
export const v2Transaction = (entry, extra = "") => `${openTransaction(entry, extra)}COMMIT;\n`;
const literal = value => `'${String(value).replaceAll("'", "''")}'`;

/**
 * Review A13.2/A13.3: every security-relevant object, as key -> hash of what it is now. Routines (definition, owner,
 * grants, security settings), row-security policies, tables, views and sequences (owner, grants, row-security
 * switches, view definitions and options), column grants, schemas, triggers, roles' powers, role memberships,
 * default privileges and this database's grants. graphile-worker's own schema is left to its versioned migrations.
 */
export async function securitySnapshot(client) {
  const user = "n.nspname NOT IN ('pg_catalog', 'information_schema', 'graphile_worker') AND n.nspname NOT LIKE 'pg\\_%'";
  const { rows } = await client.query(`
    SELECT 'function:' || p.oid::regprocedure::text AS key,
      md5(pg_get_functiondef(p.oid) || '|' || p.proowner::regrole::text || '|' || coalesce(p.proacl::text, '') || '|' ||
          p.prosecdef::text || '|' || coalesce(p.proconfig::text, '')) AS hash
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${user} AND p.prokind IN ('f', 'p')
    UNION ALL
    SELECT 'policy:' || c.oid::regclass::text || '.' || pol.polname,
      md5(coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || '|' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ||
          '|' || pol.polcmd::text || '|' || pol.polpermissive::text || '|' ||
          array_to_string(ARRAY(SELECT r::regrole::text FROM unnest(pol.polroles) r ORDER BY 1), ','))
    FROM pg_policy pol JOIN pg_class c ON c.oid = pol.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user}
    UNION ALL
    SELECT 'relation:' || c.oid::regclass::text,
      md5(c.relkind::text || '|' || c.relowner::regrole::text || '|' || coalesce(c.relacl::text, '') || '|' ||
          c.relrowsecurity::text || c.relforcerowsecurity::text || '|' || coalesce(c.reloptions::text, '') || '|' ||
          CASE WHEN c.relkind IN ('v', 'm') THEN coalesce(pg_get_viewdef(c.oid), '') ELSE '' END)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION ALL
    SELECT 'column:' || c.oid::regclass::text || '.' || a.attname, md5(a.attacl::text)
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${user} AND a.attacl IS NOT NULL AND NOT a.attisdropped
    UNION ALL
    SELECT 'schema:' || n.nspname, md5(n.nspowner::regrole::text || '|' || coalesce(n.nspacl::text, '')) FROM pg_namespace n WHERE ${user}
    UNION ALL
    SELECT 'trigger:' || c.oid::regclass::text || '.' || t.tgname, md5(pg_get_triggerdef(t.oid) || '|' || t.tgenabled::text)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${user} AND NOT t.tgisinternal
    UNION ALL
    SELECT 'role:' || r.rolname, md5(concat_ws('|', r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
      r.rolreplication, r.rolbypassrls, r.rolconnlimit, coalesce(r.rolconfig::text, '')))
    FROM pg_roles r WHERE r.rolname NOT LIKE 'pg\\_%'
    UNION ALL
    SELECT 'member:' || m.roleid::regrole::text || '>' || m.member::regrole::text,
      md5(concat_ws('|', m.admin_option, m.inherit_option, m.set_option))
    FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname NOT LIKE 'pg\\_%'
    UNION ALL
    SELECT 'default-acl:' || d.defaclrole::regrole::text || ':' || coalesce(d.defaclnamespace::regnamespace::text, '*') || ':' || d.defaclobjtype::text,
      md5(d.defaclacl::text) FROM pg_default_acl d
    UNION ALL
    SELECT 'database:' || d.datname, md5(coalesce(d.datacl::text, '')) FROM pg_database d WHERE d.datname = current_database()`);
  return new Map(rows.map(row => [row.key, row.hash]));
}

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

/** The changes one migration made that its reviewed entry doesn't name with exactly that result. */
export function unreviewedChanges(changes, reviewed = {}) {
  return changes.filter(({ key, hash }) => !Object.hasOwn(reviewed, key) || reviewed[key] !== hash);
}

/**
 * Firm separation, read only (review A13.3), on top of the security comparison. locks: the plan-to-10 guard's
 * job-bound firm locks (tools/v2/firm-lock/guard.mjs firmLockFailures: every job-bound table the runtime login can
 * touch has a working v2_practice_firm lock); must always be empty. structural: tenant tables an app login can touch
 * without forced row security, table grants to PUBLIC in the app schemas, app logins above row security; an update
 * may add none (newFirmProblems), whatever the database already had.
 */
export async function firmSeparationProblems(client) {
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
  return { locks, structural: rows.map(row => row.problem) };
}

/** What firm separation lost since `baseline` (a firmSeparationProblems result from before the update). */
export async function newFirmProblems(client, baseline) {
  const now = await firmSeparationProblems(client);
  const had = new Set(baseline.structural);
  return [...now.locks, ...now.structural.filter(problem => !had.has(problem))];
}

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
 * @param {{ backup: string, openCopy: () => Promise<{ query: Function, end: Function }>, plan?: Awaited<ReturnType<typeof pilotMigrationPlan>>,
 *   now?: number, allowlist?: Record<string, { sha256: string, objects: Record<string, string | null> }>, lockWaitMs?: number }} options
 *   openCopy connects the admin login to BACKUP_COPY on the same server.
 * @returns {Promise<string[]>} the migrations applied ("kind:name"), empty when the database was already current
 */
export async function updatePilot(client, targets, { backup, openCopy, plan, now, allowlist, lockWaitMs = LIMITS.lockWaitMs } = {}, env = process.env) {
  if (env.JOBGUARD_ENV !== PILOT_ENV) throw new Error(`Pilot update requires JOBGUARD_ENV=${PILOT_ENV}`);
  const backupSha = checkBackupFile(backup, now);
  await takeLock(client, lockWaitMs);
  try {
    const { rows: [target] } = await client.query("SELECT current_database() AS name");
    if (target.name !== database) throw new Error(`Pilot update requires ${database}`);
    if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update refused: this database is not marked pilot");
    const { rows: [present] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS ledger, to_regclass($2) IS NOT NULL AS state", [LEDGER, UPDATE_STATE]);
    if (!present.ledger) throw new Error("Pilot update refused: no migration ledger (bootstrapped before PH-3)");
    if (!present.state) throw new Error("Pilot update refused: no update state (bootstrapped before the PH-3 review fixes)");
    const { rows: [held] } = await client.query(`SELECT ${UPDATE_BLOCKED} AS blocked`);
    if (held.blocked) {
      throw new Error(`Pilot update refused: an earlier ${held.blocked}. Keep the apps stopped and restore that update's pre-update backup (runbook section 7) first`);
    }
    // A13.12: an updater killed between GRANT and REVOKE leaves the queue login able to create schemas. Put it back.
    if (await queueCanCreate(client)) {
      await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`);
      console.warn("Pilot update: the queue login still had CREATE from an interrupted update; revoked");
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
    // A13.5/A13.6/A13.8: the backup is checked now the lock is held, against the live data as it is now.
    if (typeof openCopy !== "function") throw new Error(`Pilot update refused: no way to read the restored backup copy ${BACKUP_COPY}`);
    await verifyBackupCopy(client, openCopy, { sha: backupSha, now });
    const queue = await graphileStatus(client);
    const baseline = await firmSeparationProblems(client);
    if (baseline.locks.length) throw new Error(`Pilot update refused: the firm-lock guard fails on the current database: ${baseline.locks.join(" | ")}`);
    if (!pending.length && queue.ready) return [];

    const release = sha256(releasePlan.map(entry => `${keyOf(entry)}:${entry.sha256}`).join("\n"));
    const { rows: [run] } = await client.query(`INSERT INTO ${UPDATE_STATE}(release_sha256, backup_sha256, state) VALUES ($1,$2,'running') RETURNING id`,
      [release, backupSha]);
    try {
      await client.query(`SET lock_timeout = '${LIMITS.lockTimeout}'; SET statement_timeout = '${LIMITS.statementTimeout}'`);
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
        try { await runMigrations({ connectionString: targets.graphileUrl }); }
        finally { await client.query(`REVOKE CREATE ON DATABASE "${database}" FROM jobguard_v2_queue`); }
        const after = await graphileStatus(client);
        if (!after.ready) throw new Error(`Pilot update: the queue schema is at ${after.applied}, not ${after.latest}`);
      }
      if (await queueCanCreate(client)) throw new Error("Pilot update: the queue login kept CREATE on the database");
      if (await deploymentMode(client) !== "pilot") throw new Error("Pilot update: the pilot marker changed");
      const problems = await newFirmProblems(client, baseline);
      if (problems.length) throw new Error(`Pilot update: firm-separation check failed: ${problems.join(" | ")}`);
      await client.query(`UPDATE ${UPDATE_STATE} SET state = 'done', finished_at = clock_timestamp() WHERE id = $1`, [run.id]);
      return pending.map(keyOf);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`UPDATE ${UPDATE_STATE} SET state = 'failed', detail = $2, finished_at = clock_timestamp() WHERE id = $1`,
        [run.id, String(error.message).slice(0, 2000)]).catch(() => undefined);
      throw new Error(`${error.message}. The update is marked failed: keep the apps stopped and restore the pre-update backup (runbook section 7)`);
    } finally {
      await client.query("RESET lock_timeout; RESET statement_timeout").catch(() => undefined);
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${LOCK_KEY})`).catch(() => undefined);
  }
}

/**
 * One V2 file: its transaction is opened (file + ledger row), then, still inside it, the security comparison and the
 * firm-separation checks run; only if both pass does it commit. Anything else rolls the whole file back.
 */
async function applyChecked(client, entry, twin, reviewed, baseline) {
  const sql = openTransaction(entry, twin);
  const before = await securitySnapshot(client);
  await client.query(sql);
  // Proves the transaction is still open (a SAVEPOINT outside one is an error), so nothing has committed yet.
  await client.query("SAVEPOINT pilot_update_checks; RELEASE SAVEPOINT pilot_update_checks");
  const unreviewed = unreviewedChanges(securityChanges(before, await securitySnapshot(client)), reviewed);
  if (unreviewed.length) {
    throw new Error(`Pilot update refused: ${entry.name} changes security objects nobody reviewed for it: ${unreviewed.map(({ key, hash }) => `${key} -> ${hash ?? "removed"}`).join(", ")} (rolled back; add them to tools/v2/pilot-security-changes.json under its sha-256 only after review)`);
  }
  const problems = await newFirmProblems(client, baseline);
  if (problems.length) throw new Error(`Pilot update refused: ${entry.name} breaks firm separation: ${problems.join(" | ")} (rolled back)`);
  await client.query("COMMIT");
}

async function main() {
  const settings = pilotSettings(process.env);
  const [expectedSystemId, flag, backup] = process.argv.slice(2);
  if (!/^\d+$/u.test(expectedSystemId ?? "")) throw new Error("Pilot update requires the PostgreSQL server identity");
  if (flag !== "--backup") throw new Error("Pilot update requires --backup <pg_dump file>");
  const { Pool, Client } = await import("../../packages/db/node_modules/pg/esm/index.mjs");
  const pool = new Pool({ connectionString: settings.migrationUrl, max: 1 });
  const copyUrl = new URL(settings.migrationUrl);
  copyUrl.pathname = `/${BACKUP_COPY}`;
  const openCopy = async () => { const other = new Client({ connectionString: copyUrl.href }); await other.connect(); return other; };
  const client = await pool.connect();
  try {
    await assertPostgresTarget(client, expectedSystemId, false);
    const applied = await updatePilot(client, settings, { backup, openCopy });
    console.log(applied.length ? `V2 pilot updated: ${applied.join(", ")}` : "V2 pilot already current: nothing applied");
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
