// PH-3 review Q8 A13.5/A13.6: the pre-update dump is taken, restored and checked by the updater itself, with the
// PostgreSQL 16 client tools in the pilot image (deploy/pilot/Dockerfile), so nothing it relies on comes from a
// caller: it picks the file name, writes the file, hashes it, restores that same file and compares what the restore
// made with the live database. The recovery after a failed update (pilot-recover.mjs) restores the same file the
// same way and must get exactly what the update recorded here.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, createReadStream, openSync } from "node:fs";
import { basename, join } from "node:path";

/** Where the updater's dump goes and what it is called: deploy/pilot/backups (mounted at /backups), one per run. */
export const BACKUP_NAME = /^pre-update-\d{8}T\d{6}Z\.dump$/u;
export const backupName = (when = new Date()) => `pre-update-${when.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z")}.dump`;

/** Time limits for the client tools (review A13.8): a dump or restore that hangs is killed. */
export const TOOL_LIMITS = Object.freeze({ dumpMs: 60 * 60_000, restoreMs: 60 * 60_000 });

/**
 * The environment a client tool connects with: the parts of a connection URL as PG* variables (so no password is on
 * a command line), the update's connection name, and nothing else from the caller's environment but PATH.
 */
export function pgEnv(connectionString, { database, application } = {}) {
  const url = new URL(connectionString);
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    PGHOST: decodeURIComponent(url.hostname), PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: database ?? decodeURIComponent(url.pathname.slice(1)),
    PGCONNECT_TIMEOUT: "30",
  };
  if (application) env.PGAPPNAME = application;
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

/**
 * Runs one client tool to the end, or kills it at the time limit (review A13.8). stdout goes to `out` (a file
 * descriptor) when given. Resolves to its stdout text otherwise; rejects with the end of what it wrote to stderr.
 */
export function runTool(command, args, { env, timeoutMs, out } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", out ?? "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout?.on("data", chunk => { stdout += chunk; });
    // The start of what it wrote: the error line comes first (pg_dump's "detail" after it can be very long).
    child.stderr.on("data", chunk => { if (stderr.length < 8000) stderr += chunk; });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("error", error => { clearTimeout(timer); reject(new Error(`${basename(command)} could not run: ${error.message}`)); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${basename(command)} did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped`));
      else if (code !== 0) {
        const lines = stderr.trim().split("\n");
        const errors = lines.filter(line => /error/iu.test(line));
        reject(new Error(`${basename(command)} failed (${signal ?? `exit ${code}`}): ${(errors.length ? errors : lines).slice(0, 3).map(line => line.slice(0, 300)).join(" / ")}`));
      }
      else resolve(stdout);
    });
  });
}

/** The file's sha-256, read as a stream (a dump is never held in memory whole). */
export async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * A pg_dump -Fc of the live database into a new file in `dir`, written only by this process (created here, mode
 * 600, refused if the name exists). Returns { file, name, sha256 }.
 */
export async function takeDump(dir, connectionString, { tools = {}, limits = TOOL_LIMITS, application, when, lockTimeout = "30s", snapshot } = {}) {
  const name = backupName(when);
  const file = join(dir, name);
  let fd;
  try { fd = openSync(file, "wx", 0o600); } catch (error) {
    throw new Error(`Pilot update refused: can't create the pre-update dump ${name} (${error.code ?? error.message})`);
  }
  try {
    // A table lock held elsewhere stops the dump at the update's lock limit, not after the whole dump limit.
    // snapshot (review Q12): the write watch's own starting point, so the dump holds exactly what was committed before
    // the watch began and the watch sees exactly what was committed after.
    const args = ["--format=custom", `--lock-wait-timeout=${lockTimeout}`, ...(snapshot ? [`--snapshot=${snapshot}`] : [])];
    await runTool(tools.pgDump ?? "pg_dump", args, { env: pgEnv(connectionString, { application }), timeoutMs: limits.dumpMs, out: fd });
  } finally { closeSync(fd); }
  return { file, name, sha256: await fileSha256(file) };
}

/** The comment that marks a database this tooling made as a throwaway copy (review Q9): only such a one is replaced. */
export const DISPOSABLE = "jobguard-pilot-disposable-copy";

/**
 * Replaces database `name` on the same server with a whole restore of `file`: created from template0 with `owner`,
 * marked DISPOSABLE and closed to every login but the superuser (CONNECTION LIMIT 0, review Q9 write freeze), then
 * pg_restore --exit-on-error --single-transaction, so a dump that is cut short, corrupt or doesn't restore leaves an
 * empty database and an error, never half a copy that looks whole. An existing database of that name is dropped only
 * when it carries the DISPOSABLE mark and nothing is connected to it (review Q9): anything else is refused, never
 * destroyed. `control` is a connection to another database on the server.
 */
export async function restoreInto(control, name, file, connectionString, { owner, tools = {}, limits = TOOL_LIMITS, application } = {}) {
  if (!/^[a-z_][a-z0-9_]*$/u.test(name)) throw new Error(`not a plain database name: ${name}`);
  await dropDisposable(control, name);
  await control.query(`CREATE DATABASE ${name} TEMPLATE template0 CONNECTION LIMIT 0${owner ? ` OWNER ${quoteIdent(owner)}` : ""}`);
  await control.query(`COMMENT ON DATABASE ${name} IS '${DISPOSABLE}'`);
  await runTool(tools.pgRestore ?? "pg_restore", ["--exit-on-error", "--single-transaction", `--dbname=${name}`, file],
    { env: pgEnv(connectionString, { database: name, application }), timeoutMs: limits.restoreMs });
}

/** Drops database `name` if it exists, only when it is a DISPOSABLE copy with nothing connected; else refuses. */
export async function dropDisposable(control, name, { waitMs = 10_000 } = {}) {
  // PH3-LATER-Q13 (4), seen in CI 29 Dec: a session the previous step just closed can still be listed for a moment, so
  // one still there gets up to waitMs to go (as the recovery's busy check gives); one that stays is refused.
  for (const deadline = Date.now() + waitMs; ;) {
    const { rows: [found] } = await control.query(`SELECT shobj_description(d.oid, 'pg_database') AS mark,
        (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datid = d.oid AND a.pid <> pg_backend_pid()) AS sessions
      FROM pg_database d WHERE d.datname = $1`, [name]);
    if (!found) return;
    if (found.mark !== DISPOSABLE) throw new Error(`a database named ${name} already exists and is not a copy this tooling made: refused, nothing dropped (look into it, then drop or rename it by hand)`);
    if (!found.sessions) break;
    if (Date.now() >= deadline) throw new Error(`${found.sessions} session(s) are connected to the earlier copy ${name}: refused, nothing dropped`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await control.query(`DROP DATABASE ${name}`);
}

/**
 * Review Q9/Q11 A13.6: the write freeze. No login but the superuser (the updater's own) can connect to database `name`
 * from now on (CONNECTION LIMIT 0: PostgreSQL exempts only superusers), and every other session in it, a superuser's
 * included, is ended and confirmed gone. Taken before the pre-update dump, so no work can be committed after the dump
 * that a recovery would take away; lifted (openWrites) only when the update is done, or the recovery has finished.
 *
 * Privileged writers (review Q11): it refuses unless the updater's login is the server's only superuser login and no
 * other login can bypass row security, so the only login the freeze can't keep out is the updater's own: in the pilot
 * that is jobguard_v2_admin, whose password only the host scripts use, and every one of them that writes takes the
 * same host lock as update.sh and recover.sh (backup.sh too), so none can run during an update or a recovery. A
 * person (or anything else) using that login during an update is the one case the freeze can't stop: the write watch
 * (startWriteWatch, review Q12) records whatever such a session commits, and the recovery refuses to replace the
 * database while it holds any, so nothing it did can be lost unnoticed.
 */
export async function freezeWrites(control, name, { waitMs = 30_000 } = {}) {
  const { rows: [me] } = await control.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
  if (!me?.rolsuper) throw new Error("Pilot update refused: the update login must be the database superuser (the write freeze lets only it in)");
  const { rows: others0 } = await control.query(`SELECT rolname FROM pg_roles
    WHERE rolcanlogin AND (rolsuper OR rolbypassrls) AND rolname <> current_user ORDER BY 1`);
  if (others0.length) throw new Error(`Pilot update refused: other logins can write past the write freeze (${others0.map(row => row.rolname).join(", ")}: superuser or above row security); the updater's must be the only one`);
  await control.query(`ALTER DATABASE ${quoteIdent(name)} CONNECTION LIMIT 0`);
  const others = `FROM pg_stat_activity a
    WHERE a.datname = $1 AND a.pid <> pg_backend_pid() AND a.backend_type = 'client backend'`;
  await control.query(`SELECT pg_terminate_backend(a.pid) ${others}`, [name]);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows: [left] } = await control.query(`SELECT count(*)::int AS n ${others}`, [name]);
    if (!left.n) return;
    if (Date.now() >= deadline) throw new Error(`Pilot update refused: ${left.n} app session(s) in ${name} did not end`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

/**
 * Review Q12 A13.6: the write watch. The freeze can't keep out the updater's own superuser login, so a person (or a
 * script) using it could still commit work after the pre-update dump, which a recovery would take away. Rather than
 * rely on nobody doing so, every such commit is recorded: a logical replication slot (WRITE_WATCH, test_decoding) is
 * made on the live database just before the dump, and the dump is taken from the slot's own snapshot, so every row
 * change committed after the dump is in the slot and nothing in the slot is in the dump. The update's own sessions
 * mark their work with a replication origin (markOwnWrites), which the watch leaves out (only-local), so what it shows
 * is exactly the work a recovery would lose. The recovery reads it (laterWrites) before it lets the restored database
 * stand, and refuses while there is any, unless a person has looked at that exact list and accepted losing it.
 * The slot follows the database (by oid) through the recovery's rename, so after the swap it still watches the
 * database the recovery replaced. Needs wal_level=logical (deploy/pilot/compose.yml); max_slot_wal_keep_size there
 * caps the WAL a forgotten slot can keep, and a slot that lost WAL reads as a lost watch (refused the same way).
 */
export const WRITE_WATCH = "jobguard_pilot_write_watch";
/** The replication origins the update's own sessions mark their commits with (one per session: an origin is held by one at a time). */
export const UPDATE_ORIGINS = Object.freeze({ main: "jobguard_pilot_update", queue: "jobguard_pilot_update_queue" });

/** Marks every commit of this session as the update's own (so the write watch leaves it out). Superuser only. */
export async function markOwnWrites(client, origin = UPDATE_ORIGINS.main) {
  await client.query("SELECT pg_replication_origin_session_reset() WHERE pg_replication_origin_session_is_setup()");
  await client.query("SELECT pg_replication_origin_create($1) WHERE NOT EXISTS (SELECT 1 FROM pg_replication_origin WHERE roname = $1)", [origin]);
  await client.query("SELECT pg_replication_origin_session_setup($1)", [origin]);
}

/** Stops marking this session's commits (the connection may be reused by the caller). */
export async function unmarkOwnWrites(client) {
  await client.query("SELECT pg_replication_origin_session_reset() WHERE pg_replication_origin_session_is_setup()");
}

/**
 * Starts the write watch: drops a slot an earlier update or recovery left (only called when no update holds, so it
 * watches nothing worth keeping), then makes it over `replication` (a replication=database connection to the live
 * database) and returns the snapshot name to dump from. The replication connection must stay open, idle, until the
 * dump has started (release() closes it).
 */
export async function startWriteWatch(control, openReplication) {
  const { rows: [level] } = await control.query("SELECT current_setting('wal_level') AS value");
  if (level.value !== "logical") throw new Error(`Pilot update refused: the database server runs with wal_level=${level.value}, not logical, so the write watch can't run (restart postgres with deploy/pilot/compose.yml of this release)`);
  await dropWriteWatch(control);
  const replication = await openReplication();
  try {
    const { rows: [slot] } = await replication.query(`CREATE_REPLICATION_SLOT ${WRITE_WATCH} LOGICAL test_decoding EXPORT_SNAPSHOT`);
    let ended;
    // consistentPoint (review Q13): where the watch starts; the update records it, and the recovery requires the slot
    // to still start there, unconsumed (watchContinuous).
    return { snapshot: slot.snapshot_name, consistentPoint: slot.consistent_point, release: () => (ended ??= replication.end().catch(() => undefined)) };
  } catch (error) { await replication.end().catch(() => undefined); throw error; }
}

/** Drops the write watch if there is one (from any database on the server). */
export async function dropWriteWatch(control) {
  await control.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1`, [WRITE_WATCH]);
}

/**
 * What the write watch holds, read without using it up (peek), from a connection to the database it watches: the
 * row changes other sessions committed since it began (the update's own, marked by origin, are left out), as text
 * lines (BEGIN/table .../COMMIT), at most `limit` changes (more: true when cut off there). { lost } when nothing can
 * be ruled out: no watch on this database, one that can no longer be read (WAL past max_slot_wal_keep_size), or
 * (review Q13) one that doesn't still start at `from`, the point the update recorded when it made the watch.
 */
export async function laterWrites(client, { limit = 2000, from } = {}) {
  const { rows: [slot] } = await client.query(`SELECT wal_status, plugin, confirmed_flush_lsn::text AS flushed,
      (restart_lsn <= $2::pg_lsn) AS covers, (confirmed_flush_lsn = $2::pg_lsn) AS unread
    FROM pg_replication_slots WHERE slot_name = $1 AND database = current_database() AND slot_type = 'logical'`, [WRITE_WATCH, from ?? "0/0"]);
  if (!slot) return { lost: "there is no write watch on this database" };
  if (slot.wal_status === "lost") return { lost: "the write watch lost the WAL it needed (more than max_slot_wal_keep_size was written)" };
  // Review Q13: it must be the update's own watch, never read past (consumed) and never replaced: one made later, or
  // one whose changes were taken, starts after the point the update recorded, and could look clean when it isn't.
  if (!from) return { lost: "the update recorded no starting point for its write watch" };
  if (slot.plugin !== "test_decoding" || !slot.covers || !slot.unread) {
    return { lost: `the write watch does not run unbroken from the update's dump (it was recorded at ${from}, it now reads from ${slot.flushed}: replaced, or its changes were taken)` };
  }
  try {
    const { rows } = await client.query(`SELECT data FROM pg_logical_slot_peek_changes($1, NULL, $2,
      'only-local', '1', 'skip-empty-xacts', '1', 'include-xids', '1')`, [WRITE_WATCH, limit]);
    return { changes: rows.map(row => row.data), more: rows.length >= limit };
  } catch (error) { return { lost: `the write watch could not be read (${error.message})` }; }
}

/** Lifts the write freeze: the app logins can connect again (the start gate still decides whether the apps start). */
export async function openWrites(control, name) {
  await control.query(`ALTER DATABASE ${quoteIdent(name)} CONNECTION LIMIT -1`);
}

export const quoteIdent = name => `"${String(name).replaceAll('"', '""')}"`;

/** A map's entries, sorted, as one sha-256: the same map always gives the same value. */
export const mapSha256 = map => createHash("sha256").update(JSON.stringify([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))).digest("hex");

/**
 * This database's own settings that a restore without --create doesn't bring: its owner, its grants (null = the
 * owner's defaults) and per-database settings (ALTER DATABASE ... SET and ALTER ROLE ... IN DATABASE ... SET).
 */
export async function databaseSettings(client) {
  const { rows: [row] } = await client.query(`SELECT d.datdba::regrole::text AS owner, d.datacl::text AS acl,
      coalesce((SELECT json_agg(json_build_object('role', CASE WHEN s.setrole = 0 THEN NULL ELSE s.setrole::regrole::text END, 'config', s.setconfig)
        ORDER BY s.setrole) FROM pg_db_role_setting s WHERE s.setdatabase = d.oid), '[]'::json) AS settings
    FROM pg_database d WHERE d.datname = current_database()`);
  return row;
}

/**
 * Gives database `name` the owner, grants and per-database settings `wanted` holds (databaseSettings of the
 * database it stands in for). Run from a connection to another database.
 */
export async function applyDatabaseSettings(control, name, wanted) {
  const db = quoteIdent(name);
  await control.query(`ALTER DATABASE ${db} OWNER TO ${quoteIdent(wanted.owner)}`);
  if (wanted.acl !== null) {
    await control.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    const { rows } = await control.query(`SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(x.grantee::regrole::text) END AS grantee,
        x.privilege_type, x.is_grantable, x.grantor::regrole::text AS grantor
      FROM aclexplode($1::aclitem[]) x WHERE x.grantee <> (SELECT oid FROM pg_roles WHERE rolname = $2)`, [wanted.acl, wanted.owner]);
    for (const row of rows) {
      await control.query(`GRANT ${row.privilege_type} ON DATABASE ${db} TO ${row.grantee}${row.is_grantable ? " WITH GRANT OPTION" : ""}`);
    }
  }
  await control.query(`ALTER DATABASE ${db} RESET ALL`);
  for (const setting of wanted.settings) {
    for (const item of setting.config) {
      const at = item.indexOf("=");
      const [key, value] = [item.slice(0, at), item.slice(at + 1)];
      if (!/^[a-z_][a-z0-9_.]*$/iu.test(key)) throw new Error(`not a plain setting name: ${key}`);
      const literal = `'${value.replaceAll("'", "''")}'`;
      await control.query(setting.role
        ? `ALTER ROLE ${quoteIdent(setting.role)} IN DATABASE ${db} SET ${key} = ${literal}`
        : `ALTER DATABASE ${db} SET ${key} = ${literal}`);
    }
  }
}
