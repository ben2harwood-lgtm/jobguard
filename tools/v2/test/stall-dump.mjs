// Test-only diagnostic. When one of the seed suite's own HTTP requests has had no answer for a while, print what the
// database is doing at that moment, so a stall names its route and its lock instead of only "fetch failed" after 300 s.
// It reads only pg_stat_activity and pg_locks over its own short-lived connection and changes nothing.
import { Client } from "../../../packages/db/node_modules/pg/esm/index.mjs";

export const STALL_AFTER_MS = 60_000;

const ACTIVITY = `SELECT a.pid, a.usename, a.application_name, a.state, a.wait_event_type, a.wait_event,
    round(extract(epoch FROM clock_timestamp() - a.xact_start))::int AS xact_seconds,
    round(extract(epoch FROM clock_timestamp() - a.query_start))::int AS query_seconds,
    pg_blocking_pids(a.pid) AS blocked_by, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 300) AS query
  FROM pg_stat_activity a
  WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND a.state IS DISTINCT FROM 'idle'
  ORDER BY a.xact_start NULLS LAST`;

const WAITING_LOCKS = `SELECT l.pid, l.locktype, l.mode, l.relation::regclass::text AS relation, l.objid, l.classid
  FROM pg_locks l WHERE NOT l.granted ORDER BY l.pid`;

export async function dumpDatabaseActivity(connectionString, label, log = console.error) {
  const client = new Client({ connectionString, application_name: "seed-stall-dump", connectionTimeoutMillis: 10_000,
    query_timeout: 15_000 });
  client.on("error", () => {}); // a dropped dump connection must never crash the test process
  try {
    await client.connect();
    await client.query("SET statement_timeout = 10000");
    const activity = (await client.query(ACTIVITY)).rows;
    const waiting = (await client.query(WAITING_LOCKS)).rows;
    log(`[seed-stall] ${label}: ${activity.length} busy backends, ${waiting.length} waiting locks`);
    for (const row of activity) log(`[seed-stall] activity ${JSON.stringify(row)}`);
    for (const row of waiting) log(`[seed-stall] waiting-lock ${JSON.stringify(row)}`);
  } catch (error) {
    log(`[seed-stall] ${label}: could not read database activity: ${error?.message ?? error}`);
  } finally {
    await client.end().catch(() => {});
  }
}

// Runs `send` (which returns the fetch promise). If it has not settled after `afterMs`, dumps database activity once,
// naming the method and path. The request itself is untouched: same result, same error, same timing (the dump runs
// beside it and is never awaited; its own open connection keeps the process alive until it has printed).
export async function watchStall(send, { method, path, connectionString, afterMs = STALL_AFTER_MS, dump = dumpDatabaseActivity }) {
  const started = Date.now();
  const timer = setTimeout(() => {
    Promise.resolve()
      .then(() => dump(connectionString, `${method} ${path} has had no answer for ${Math.round((Date.now() - started) / 1000)} s`))
      .catch(() => {});
  }, afterMs);
  timer.unref?.();
  try {
    return await send();
  } finally {
    clearTimeout(timer);
  }
}
