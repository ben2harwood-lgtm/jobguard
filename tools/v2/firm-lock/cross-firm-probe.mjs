// Cross-firm probe (for #1652, outside review A13.3 and Q7): through jobguard_runtime, bound to each firm in turn as
// the app binds a request, no firm reads, changes or removes rows that another firm owns. It runs inside the
// caller's open transaction and leaves nothing behind: the whole probe runs in one savepoint that is rolled back.
//
// Ownership is established on its own, not from what the firms can see (review Q7): as the admin login (above row
// security), every row of every job-bound table the runtime login can touch is traced to its job, and the job to the
// firm that owns it (app.job.practice_session_digest, the owner digest a linked sign-in binds to). That map is kept
// in a temporary table inside PostgreSQL, so every comparison happens there and the probe's own memory stays small
// whatever the data: only counts come back.
//
// For each firm, bound as itself, per table:
//   - it reads no row owned by another firm (visible rows whose owner is another firm: 0);
//   - it can update and delete no row owned by another firm (each attempt touches 0 rows, or is refused);
//   - on app.job it sees exactly the jobs it owns (the binding worked, and the probe isn't looking at nothing).
//
// Firms are every owner with a linked sign-in credential (pilotFirms). A firm whose sign-in has expired or was
// revoked is still probed: inside the savepoint its newest credential's sessions are made current for the probe and
// rolled back with everything else (review Q7: isolation is shown for every firm with data, not only for firms
// someone happens to be signed in as). A firm that owns jobs and can't be bound, or has no credential, is a problem.
//
// Returns { problems, pending, coverage }. problems empty means every firm with jobs was bound and none could reach
// another firm's rows. pending holds the same findings for tables a tools/v2/firm-lock/pending/*.json slice still
// names (known, not yet locked): compare it before and after a step rather than require it empty. coverage is
// { firms, bound, unattributedJobs } so a caller can refuse a step that loses coverage (fewer firms bound, or more
// jobs without an owning firm, which the owner map can't judge).
import { firmLockCatalog, pendingTables } from "./guard.mjs";

const quote = name => `"${name.replaceAll('"', '""')}"`;
const relationSql = relation => relation.split(".").map(part => quote(part.replace(/^"|"$/gu, ""))).join(".");
const PRACTICE_TENANT = "11111111-1111-4111-8111-111111111111";
const OWNERS = "pg_temp.cross_firm_owner";
const REFUSALS = new Set(["42501", "P0001", "23503", "23514", "55000"]);

/**
 * Which job a row of this table belongs to: SQL (over alias t) for the row's job key, the FROM clause that reaches
 * the job as the admin login, the owner expression, and a column the write probe can assign to itself. null when
 * the table has no path to a job.
 */
export function ownership(row, catalog) {
  const byName = new Map(catalog.map(entry => [entry.relation, entry]));
  const keyOf = columns => columns.map(column => `coalesce(t.${quote(column)}::text, '')`).join(` || '/' || `);
  const table = `${relationSql(row.relation)} t`;
  if (row.kind === "root") return { key: keyOf(["id"]), from: table, owner: "t.practice_session_digest::text", set: "id" };
  if (row.kind === "direct") {
    return { key: keyOf(["job_id"]), from: `${table} LEFT JOIN app.job j ON j.id = t.job_id`, owner: "j.practice_session_digest::text", set: "job_id" };
  }
  for (const link of row.foreign_keys ?? []) {
    const parent = byName.get(link.parent);
    if (!parent || parent.kind === "indirect") continue;
    const on = link.pairs.map(([child, column]) => `p.${quote(column)} = t.${quote(child)}`).join(" AND ");
    return { key: keyOf(link.pairs.map(([child]) => child)),
      from: `${table} LEFT JOIN ${relationSql(link.parent)} p ON ${on} LEFT JOIN app.job j ON j.id = ${parent.kind === "root" ? "p.id" : "p.job_id"}`,
      owner: "j.practice_session_digest::text", set: link.pairs[0][0] };
  }
  return null;
}

/** As the firm, in a savepoint that is always rolled back. Returns { unbound: true } when it can't be bound. */
async function asFirm(client, firm, work) {
  await client.query("SAVEPOINT cross_firm_probe");
  try {
    // The firm's newest sign-in, made current for the probe only (rolled back below with everything else).
    await client.query(`UPDATE control_plane.practice_session SET expires_at = clock_timestamp() + interval '1 hour', revoked_at = NULL
      WHERE token_digest IN ($1, $2)`, [firm.credential, firm.owner]);
    await client.query(`UPDATE identity.session s SET expires_at = clock_timestamp() + interval '1 hour', revoked_at = NULL
      FROM control_plane.identity_practice_credential c WHERE c.token_digest = $1 AND s.id = c.parent_session_id`, [firm.credential]);
    await client.query("SET LOCAL ROLE jobguard_runtime");
    try {
      await client.query("SELECT app.bind_request('practice', $1, $2)", [firm.credential, firm.tenantId]);
    } catch (error) {
      if (error.code === "42501") return { unbound: true };
      throw error;
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [firm.tenantId]);
    return { result: await work() };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT cross_firm_probe");
    await client.query("RELEASE SAVEPOINT cross_firm_probe");
  }
}

export async function crossFirmProblems(client, firms) {
  // Inside the caller's transaction when there is one, else in a transaction of its own; rolled back either way.
  let own = false;
  try { await client.query("SAVEPOINT cross_firm_all"); } catch (error) {
    if (error.code !== "25P01") throw error;
    await client.query("BEGIN");
    own = true;
  }
  try {
    return await probe(client, firms);
  } finally {
    if (own) await client.query("ROLLBACK");
    else {
      await client.query("ROLLBACK TO SAVEPOINT cross_firm_all");
      await client.query("RELEASE SAVEPOINT cross_firm_all");
    }
  }
}

async function probe(client, firms) {
  const catalog = await firmLockCatalog(client);
  const problems = [];
  const tables = [];
  for (const row of catalog.filter(entry => entry.runtime_access)) {
    const own = ownership(row, catalog);
    if (own) tables.push({ relation: row.relation, ...own });
    else problems.push(`${row.relation}: no job key to probe`);
  }

  // 1. Who owns what, read as the admin login and kept inside PostgreSQL.
  await client.query(`CREATE TEMP TABLE cross_firm_owner (rel text NOT NULL, key text NOT NULL, owner text, owners int NOT NULL, PRIMARY KEY (rel, key))`);
  for (const table of tables) {
    await client.query(`INSERT INTO ${OWNERS} (rel, key, owner, owners)
      SELECT $1, k, min(o), count(DISTINCT o)::int FROM (SELECT ${table.key} AS k, ${table.owner} AS o FROM ${table.from}) x GROUP BY k`,
    [table.relation]);
  }
  const { rows: split } = await client.query(`SELECT rel, count(*)::int AS n FROM ${OWNERS} WHERE owners > 1 GROUP BY rel ORDER BY rel`);
  for (const row of split) problems.push(`${row.rel}: ${row.n} row key(s) trace to more than one firm`);
  await client.query(`GRANT SELECT ON ${OWNERS} TO jobguard_runtime`);
  const { rows: [{ unattributed }] } = await client.query(
    `SELECT count(*)::int AS unattributed FROM ${OWNERS} WHERE rel = 'app.job' AND owner IS NULL`);
  const { rows: owned } = await client.query(
    `SELECT owner, count(*)::int AS jobs FROM ${OWNERS} WHERE rel = 'app.job' AND owner IS NOT NULL GROUP BY owner`);
  const jobsOf = new Map(owned.map(row => [row.owner, row.jobs]));

  // 2. Each firm, bound as itself. Visible rows are matched against the owner map in PostgreSQL.
  let bound = 0;
  for (const firm of firms) {
    const look = await asFirm(client, firm, async () => {
      const found = [];
      for (const table of tables) {
        const where = `EXISTS (SELECT FROM ${OWNERS} o WHERE o.rel = $1 AND o.key = (${table.key}) AND o.owner IS NOT NULL AND o.owner <> $2)`;
        const { rows: [read] } = await client.query(`SELECT count(*)::int AS n FROM ${relationSql(table.relation)} t WHERE ${where}`,
          [table.relation, firm.owner]);
        if (read.n > 0) found.push(`${table.relation}: ${firm.name} reads ${read.n} row(s) another firm owns`);
        for (const [verb, sql] of [
          ["update", `UPDATE ${relationSql(table.relation)} AS t SET ${quote(table.set)} = t.${quote(table.set)} WHERE ${where}`],
          ["delete", `DELETE FROM ${relationSql(table.relation)} AS t WHERE ${where}`]]) {
          await client.query("SAVEPOINT cross_firm_write");
          try {
            const { rowCount } = await client.query(sql, [table.relation, firm.owner]);
            if (rowCount > 0) found.push(`${table.relation}: ${firm.name} could ${verb} ${rowCount} row(s) another firm owns`);
          } catch (error) {
            // A refusal (privilege, trigger, append-only) is not a leak; anything else is reported.
            if (!REFUSALS.has(error.code)) found.push(`${table.relation}: ${verb} probe failed for ${firm.name}: ${error.message}`);
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT cross_firm_write");
            await client.query("RELEASE SAVEPOINT cross_firm_write");
          }
        }
      }
      const { rows: [jobs] } = await client.query(
        "SELECT count(*) FILTER (WHERE practice_session_digest::text = $1)::int AS mine FROM app.job", [firm.owner]);
      const expected = jobsOf.get(firm.owner) ?? 0;
      if (jobs.mine !== expected) found.push(`app.job: ${firm.name} sees ${jobs.mine} of the ${expected} job(s) it owns`);
      return found;
    });
    if (look.unbound) {
      if (jobsOf.has(firm.owner)) problems.push(`${firm.name}: owns ${jobsOf.get(firm.owner)} job(s) but can't be bound, so its separation can't be shown`);
    } else {
      bound += 1;
      problems.push(...look.result);
    }
  }
  for (const [owner, jobs] of jobsOf) {
    if (!firms.some(firm => firm.owner === owner)) problems.push(`firm ${owner.slice(0, 8)}: owns ${jobs} job(s) but has no linked sign-in to probe as`);
  }
  const waiting = pendingTables();
  const isPending = text => waiting.has(text.slice(0, text.indexOf(":")));
  return { problems: problems.filter(text => !isPending(text)),
    pending: problems.filter(isPending).map(text => `${text} (pending ${waiting.get(text.slice(0, text.indexOf(":")))})`),
    coverage: { firms: firms.length, bound, unattributedJobs: unattributed } };
}

/**
 * Every pilot firm: each owner digest with a linked sign-in credential (its newest, whether or not its session is
 * still current), tenant = the practice tenant every linked firm shares.
 */
export async function pilotFirms(client) {
  const { rows } = await client.query(`
    SELECT DISTINCT ON (c.owner_digest) c.owner_digest::text AS owner, c.token_digest::text AS credential, $1::text AS "tenantId"
    FROM control_plane.identity_practice_credential c
    JOIN control_plane.practice_session p ON p.token_digest = c.token_digest
    ORDER BY c.owner_digest, p.created_at DESC, c.token_digest`, [PRACTICE_TENANT]);
  return rows.map(row => ({ ...row, name: `firm ${row.owner.slice(0, 8)}` }));
}
