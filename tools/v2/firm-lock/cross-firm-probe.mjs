// Cross-firm probe (for #1652, outside review A13.3, Q7 and Q8): through jobguard_runtime, bound to each firm in turn
// as the app binds a request, no firm reads, changes or removes rows that another firm owns. It runs inside the
// caller's open transaction and leaves nothing behind: the whole probe runs in one savepoint that is rolled back.
//
// Ownership is established on its own, not from what the firms can see (review Q7), and for every job (review Q8):
// as the admin login (above row security), every job is traced to the firm that owns it. A job carries its owner's
// digest (app.job.practice_session_digest, the owner digest a linked sign-in binds to); an imported job with no
// digest of its own is traced back through what it was imported from (app.job_import_v3.source_job_id, or the
// job.adopt_in_flight receipt with matching party revisions), the same chain migration 2135's
// app.v2_firm_owns_imported_job follows, written out here again so a migration that changes that function is
// judged against the chain as it stood, not by itself. Every row of every job-bound table the runtime login can
// touch is then traced to its job. Rows that trace to no firm are a problem, never skipped (review Q8): a leak can't
// be seen in a row whose owner isn't known. Rows that name no job at all (an empty job reference) are not job rows
// and are outside this probe.
//
// Everything is kept and compared inside PostgreSQL (review Q8): the owner of every job and row, the firms and
// whether each could be bound. Firms are taken in batches, and only counts and a capped number of messages come back,
// so the probe's own memory stays the same however many jobs, rows or firms there are.
//
// For each firm, bound as itself, per table:
//   - it reads no row owned by another firm (visible rows whose owner is another firm: 0);
//   - it can update and delete no row owned by another firm (each attempt touches 0 rows, or is refused);
//   - on app.job it sees exactly the jobs it owns, imported ones included (the binding worked, and the probe isn't
//     looking at nothing).
//
// Firms are every owner with a linked sign-in credential, read inside the probe each time it runs (so a step that
// changes them is judged on what is there after it). A firm whose sign-in has expired or was revoked is still
// probed: inside the savepoint its newest credential's sessions are made current for the probe and rolled back with
// everything else (review Q7). A firm that owns jobs and can't be bound, or has no credential, is a problem.
//
// Against a baseline (recordProbeBaseline, review Q8 and Q9): every row is followed by its own identity (its primary
// key), and every row that had an owning firm must still be there, on the same job, owned by the same firm; every
// firm that could be bound must still be bound. A row that is gone, no longer names a job, or moved to another job
// or firm is refused. That is compared row by row and firm by firm, by identity, not by totals, so one job losing
// its owner while another gains one, or one firm's row moved onto another firm's job, is still seen.
//
// Returns { problems, pending, coverage, totals }. problems empty means every job has an owning firm, every firm with
// jobs was bound and none could reach another firm's rows. pending holds the other findings for tables a
// tools/v2/firm-lock/pending/*.json slice still names (known, not yet locked): compare it before and after a step
// rather than require it empty. A firm reading, changing or removing another firm's rows is never pending (review
// Q11): it is in problems whatever slice names the table. coverage is { firms, bound, unattributedJobs }. Each list holds at most DIAGNOSTICS
// messages; when there were more, its last message says how many in all, and totals has the full counts.
import { firmLockCatalog, pendingTables } from "./guard.mjs";

const quote = name => `"${name.replaceAll('"', '""')}"`;
const relationSql = relation => relation.split(".").map(part => quote(part.replace(/^"|"$/gu, ""))).join(".");
const PRACTICE_TENANT = "11111111-1111-4111-8111-111111111111";
const JOBS = "pg_temp.cross_firm_job";
const OWNERS = "pg_temp.cross_firm_owner";
const FIRMS = "pg_temp.cross_firm_firm";
const BASE_OWNERS = "pg_temp.cross_firm_base_owner";
const BASE_FIRMS = "pg_temp.cross_firm_base_firm";
const REFUSALS = new Set(["42501", "P0001", "23503", "23514", "55000"]);
/** The most messages each list returns; the rest are counted (review Q8). */
export const DIAGNOSTICS = 40;
/** Firms read and probed per batch (review Q8). */
export const FIRM_BATCH = 50;

/** Messages kept up to a cap, every one counted. */
class Findings {
  constructor(cap = DIAGNOSTICS) { this.cap = cap; this.list = []; this.total = 0; }
  add(text) { this.total += 1; if (this.list.length < this.cap) this.list.push(text); }
  /** Findings counted without a message of their own. */
  count(n) { this.total += n; }
  done() { return this.total > this.list.length ? [...this.list, `... ${this.total - this.list.length} more, ${this.total} in all`] : this.list; }
}

/**
 * Which job a row of this table belongs to, as SQL over alias t: the row's own identity (row: its primary key
 * columns, review Q9), the FROM clause that reaches the job's owner (jo, a row of the probe's job-owner table), the
 * condition for a row that names no job at all, and a column the write probe can assign to itself. null when the
 * table has no path to a job.
 */
export function ownership(row, catalog, identity) {
  const byName = new Map(catalog.map(entry => [entry.relation, entry]));
  const table = `${relationSql(row.relation)} t`;
  // Review Q11: the row's key as a JSON array of its columns' text, so no two keys can read the same (a joined text
  // like 'a/b' + 'c' and 'a' + 'b/c' could).
  const own = `jsonb_build_array(${identity.map(column => `t.${quote(column)}::text`).join(", ")})::text`;
  if (row.kind === "root") return { row: own, from: `${table} LEFT JOIN ${JOBS} jo ON jo.id = t.id`, none: "false", set: "id" };
  if (row.kind === "direct") {
    return { row: own, from: `${table} LEFT JOIN ${JOBS} jo ON jo.id = t.job_id`, none: "t.job_id IS NULL", set: "job_id" };
  }
  for (const link of row.foreign_keys ?? []) {
    const parent = byName.get(link.parent);
    if (!parent || parent.kind === "indirect") continue;
    const on = link.pairs.map(([child, column]) => `p.${quote(column)} = t.${quote(child)}`).join(" AND ");
    return { row: own,
      from: `${table} LEFT JOIN ${relationSql(link.parent)} p ON ${on} LEFT JOIN ${JOBS} jo ON jo.id = ${parent.kind === "root" ? "p.id" : "p.job_id"}`,
      none: link.pairs.map(([child]) => `t.${quote(child)} IS NULL`).join(" AND "), set: link.pairs[0][0] };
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
      await client.query("SELECT app.bind_request('practice', $1, $2)", [firm.credential, PRACTICE_TENANT]);
    } catch (error) {
      if (error.code === "42501") return { unbound: true };
      throw error;
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [PRACTICE_TENANT]);
    return { result: await work() };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT cross_firm_probe");
    await client.query("RELEASE SAVEPOINT cross_firm_probe");
  }
}

/**
 * The probe, inside the caller's transaction when there is one, else in a transaction of its own; rolled back either
 * way. Compared with the baseline when this session recorded one (recordProbeBaseline).
 */
export async function crossFirmProblems(client) {
  let own = false;
  try { await client.query("SAVEPOINT cross_firm_all"); } catch (error) {
    if (error.code !== "25P01") throw error;
    await client.query("BEGIN");
    own = true;
  }
  try {
    return await probe(client);
  } finally {
    if (own) await client.query("ROLLBACK");
    else {
      await client.query("ROLLBACK TO SAVEPOINT cross_firm_all");
      await client.query("RELEASE SAVEPOINT cross_firm_all");
    }
  }
}

/**
 * Runs the probe and keeps, for the rest of this database session, who owned every row and which firms could be
 * bound (review Q8): every later crossFirmProblems in the session is compared with it. Must run outside a
 * transaction. Everything the probe did as a firm is rolled back as always (each firm's work is in its own savepoint);
 * only the probe's own temporary tables are kept, which are this session's alone and go when it ends.
 */
export async function recordProbeBaseline(client) {
  await client.query("BEGIN");
  try {
    await client.query(`DROP TABLE IF EXISTS ${BASE_OWNERS}, ${BASE_FIRMS}`);
    const result = await probe(client);
    await client.query(`ALTER TABLE ${OWNERS} RENAME TO cross_firm_base_owner; ALTER TABLE ${FIRMS} RENAME TO cross_firm_base_firm; DROP TABLE ${JOBS}`);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * Every job's owning firm, as the admin login: its own digest, else the digests the import chain reaches (see the
 * top of this file). owners counts distinct firms, so a chain that reaches two firms is seen.
 */
async function traceJobs(client) {
  await client.query("CREATE TEMP TABLE cross_firm_job (id uuid PRIMARY KEY, owner text, owners int NOT NULL)");
  await client.query(`
    WITH RECURSIVE chain(tenant, start, id) AS (
      SELECT j.tenant_id, j.id, j.id FROM app.job j
      UNION
      SELECT c.tenant, c.start, source.id FROM chain c
      JOIN app.job cur ON cur.tenant_id = c.tenant AND cur.id = c.id AND cur.provenance = 'imported' AND cur.practice_session_digest IS NULL
      CROSS JOIN LATERAL (
        SELECT i.source_job_id AS id FROM app.job_import_v3 i WHERE i.tenant_id = c.tenant AND i.job_id = cur.id
        UNION
        SELECT origin.job_id FROM app.imported_job_baseline ib
        JOIN app.job_party_binding imported ON (imported.tenant_id, imported.job_id, imported.id) = (ib.tenant_id, ib.job_id, ib.party_binding_id)
        JOIN app.command_receipt rc ON rc.tenant_id = c.tenant AND rc.command_type = 'job.adopt_in_flight' AND rc.status = 'succeeded'
          AND rc.semantic_key = 'import:' || cur.id::text AND rc.result->>'jobId' = cur.id::text
        JOIN app.job_party_binding origin ON origin.tenant_id = c.tenant
          AND origin.job_id = CASE WHEN rc.result->>'sourceJobId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (rc.result->>'sourceJobId')::uuid END
          AND origin.job_id::text = rc.result->>'sourceJobId'
          AND origin.customer_revision_id = imported.customer_revision_id AND origin.site_revision_id = imported.site_revision_id
          AND origin.paying_party_revision_id = imported.paying_party_revision_id
        WHERE ib.tenant_id = c.tenant AND ib.job_id = cur.id
          AND NOT EXISTS (SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id = c.tenant AND i.job_id = cur.id)
      ) source
    )
    INSERT INTO ${JOBS} (id, owner, owners)
    SELECT c.start, min(x.practice_session_digest::text), count(DISTINCT x.practice_session_digest)::int
    FROM chain c LEFT JOIN app.job x ON x.tenant_id = c.tenant AND x.id = c.id AND x.practice_session_digest IS NOT NULL
    GROUP BY c.start`);
}

async function probe(client) {
  const catalog = await firmLockCatalog(client);
  const problems = new Findings();
  const tables = [];
  for (const row of catalog.filter(entry => entry.runtime_access)) {
    // Review Q9: each row is followed by its primary key, so a row moved between jobs or firms keeps its identity.
    const { rows: [pk] } = await client.query(`SELECT array_agg(a.attname::text ORDER BY k.n) AS columns
      FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(att, n)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.att
      WHERE i.indrelid = $1::regclass AND i.indisprimary`, [row.relation]);
    if (!pk.columns?.length) { problems.add(`${row.relation}: no primary key, so its rows can't be followed by identity`); continue; }
    const own = ownership(row, catalog, pk.columns);
    if (own) tables.push({ relation: row.relation, ...own });
    else problems.add(`${row.relation}: no job key to probe`);
  }

  // 1. Who owns what, read as the admin login and kept inside PostgreSQL.
  await traceJobs(client);
  await client.query("CREATE TEMP TABLE cross_firm_owner (rel text NOT NULL, row text NOT NULL, job text, owner text, owners int NOT NULL, PRIMARY KEY (rel, row))");
  for (const table of tables) {
    await client.query(`INSERT INTO ${OWNERS} (rel, row, job, owner, owners)
      SELECT $1, r, min(j), min(o), greatest(count(DISTINCT o), count(DISTINCT j), max(n))::int
      FROM (SELECT ${table.row} AS r, jo.id::text AS j, jo.owner AS o, coalesce(jo.owners, 0) AS n FROM ${table.from} WHERE NOT (${table.none})) x GROUP BY r`,
    [table.relation]);
  }
  const { rows: split } = await client.query(`SELECT rel, count(*)::int AS n FROM ${OWNERS} WHERE owners > 1 GROUP BY rel ORDER BY rel`);
  for (const row of split) problems.add(`${row.rel}: ${row.n} row(s) trace to more than one job or firm`);
  // Review Q8: a row whose job traces to no firm can't be judged, so it is a problem, not left out.
  const { rows: orphans } = await client.query(`SELECT rel, count(*)::int AS n FROM ${OWNERS} WHERE owner IS NULL GROUP BY rel ORDER BY rel`);
  for (const row of orphans) {
    problems.add(row.rel === "app.job"
      ? `app.job: ${row.n} job(s) trace to no firm (no owner digest, and no import chain to one), so their separation can't be shown`
      : `${row.rel}: ${row.n} row(s) belong to no job with an owning firm, so their separation can't be shown`);
  }
  await client.query(`GRANT SELECT ON ${OWNERS}, ${JOBS} TO jobguard_runtime`);

  // 2. The firms, kept in PostgreSQL, probed in batches.
  await client.query("CREATE TEMP TABLE cross_firm_firm (owner text PRIMARY KEY, credential text NOT NULL, bound boolean NOT NULL DEFAULT false)");
  await client.query(`INSERT INTO ${FIRMS} (owner, credential)
    SELECT DISTINCT ON (c.owner_digest) c.owner_digest::text, c.token_digest::text
    FROM control_plane.identity_practice_credential c
    JOIN control_plane.practice_session p ON p.token_digest = c.token_digest
    ORDER BY c.owner_digest, p.created_at DESC, c.token_digest`);
  let after = "";
  for (;;) {
    const { rows: batch } = await client.query(`SELECT f.owner, f.credential, (SELECT count(*)::int FROM ${JOBS} jo WHERE jo.owner = f.owner) AS jobs
      FROM ${FIRMS} f WHERE f.owner > $1 ORDER BY f.owner LIMIT ${FIRM_BATCH}`, [after]);
    if (!batch.length) break;
    after = batch.at(-1).owner;
    for (const firm of batch) {
      const name = firmName(firm.owner);
      const look = await asFirm(client, firm, async () => {
        const found = [];
        for (const table of tables) {
          const where = `EXISTS (SELECT FROM ${OWNERS} o WHERE o.rel = $1 AND o.row = (${table.row}) AND o.owner <> $2)`;
          const { rows: [read] } = await client.query(`SELECT count(*)::int AS n FROM ${relationSql(table.relation)} t WHERE ${where}`,
            [table.relation, firm.owner]);
          if (read.n > 0) found.push(`${table.relation}: ${name} reads ${read.n} row(s) another firm owns`);
          for (const [verb, sql] of [
            ["update", `UPDATE ${relationSql(table.relation)} AS t SET ${quote(table.set)} = t.${quote(table.set)} WHERE ${where}`],
            ["delete", `DELETE FROM ${relationSql(table.relation)} AS t WHERE ${where}`]]) {
            await client.query("SAVEPOINT cross_firm_write");
            try {
              const { rowCount } = await client.query(sql, [table.relation, firm.owner]);
              if (rowCount > 0) found.push(`${table.relation}: ${name} could ${verb} ${rowCount} row(s) another firm owns`);
            } catch (error) {
              // A refusal (privilege, trigger, append-only) is not a leak; anything else is reported.
              if (!REFUSALS.has(error.code)) found.push(`${table.relation}: ${verb} probe failed for ${name}: ${error.message}`);
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT cross_firm_write");
              await client.query("RELEASE SAVEPOINT cross_firm_write");
            }
          }
        }
        const { rows: [jobs] } = await client.query(`SELECT count(*)::int AS mine FROM app.job t JOIN ${JOBS} jo ON jo.id = t.id WHERE jo.owner = $1`, [firm.owner]);
        if (jobs.mine !== firm.jobs) found.push(`app.job: ${name} sees ${jobs.mine} of the ${firm.jobs} job(s) it owns`);
        return found;
      });
      if (look.unbound) {
        if (firm.jobs > 0) problems.add(`${name}: owns ${firm.jobs} job(s) but can't be bound, so its separation can't be shown`);
      } else {
        await client.query(`UPDATE ${FIRMS} SET bound = true WHERE owner = $1`, [firm.owner]);
        for (const text of look.result) problems.add(text);
      }
    }
  }
  const { rows: [{ missing }] } = await client.query(`SELECT count(DISTINCT jo.owner)::int AS missing FROM ${JOBS} jo
    WHERE jo.owner IS NOT NULL AND NOT EXISTS (SELECT FROM ${FIRMS} f WHERE f.owner = jo.owner)`);
  if (missing) {
    const { rows } = await client.query(`SELECT jo.owner, count(*)::int AS jobs FROM ${JOBS} jo
      WHERE jo.owner IS NOT NULL AND NOT EXISTS (SELECT FROM ${FIRMS} f WHERE f.owner = jo.owner) GROUP BY jo.owner ORDER BY jo.owner LIMIT ${DIAGNOSTICS}`);
    for (const row of rows) problems.add(`${firmName(row.owner)}: owns ${row.jobs} job(s) but has no linked sign-in to probe as`);
    problems.count(missing - rows.length);
  }

  // 3. Against the baseline, by identity (review Q8).
  if ((await client.query(`SELECT to_regclass('${BASE_OWNERS}') IS NOT NULL AS present`)).rows[0].present) {
    // Review Q9: a left join, so a row that is gone (or no longer names a job) is seen, not skipped.
    const { rows: moved } = await client.query(`SELECT b.rel,
        count(*) FILTER (WHERE o.row IS NULL)::int AS gone,
        count(*) FILTER (WHERE o.row IS NOT NULL AND o.owner IS DISTINCT FROM b.owner)::int AS firm,
        count(*) FILTER (WHERE o.row IS NOT NULL AND o.owner IS NOT DISTINCT FROM b.owner AND o.job IS DISTINCT FROM b.job)::int AS job
      FROM ${BASE_OWNERS} b LEFT JOIN ${OWNERS} o USING (rel, row) WHERE b.owner IS NOT NULL
      GROUP BY b.rel HAVING count(*) FILTER (WHERE o.row IS NULL OR o.owner IS DISTINCT FROM b.owner OR o.job IS DISTINCT FROM b.job) > 0
      ORDER BY b.rel`);
    for (const row of moved) {
      if (row.gone) problems.add(`${row.rel}: ${row.gone} row(s) a firm owned before are gone or no longer name a job`);
      if (row.firm) problems.add(`${row.rel}: ${row.firm} row(s) no longer trace to the firm that owned them before`);
      if (row.job) problems.add(`${row.rel}: ${row.job} row(s) moved to another job`);
    }
    // Counted, then three named (review Q9: no aggregate that grows with the number of firms).
    const lostFrom = `FROM ${BASE_FIRMS} b LEFT JOIN ${FIRMS} f USING (owner) WHERE b.bound AND f.bound IS NOT TRUE`;
    const { rows: [lost] } = await client.query(`SELECT count(*)::int AS n ${lostFrom}`);
    if (lost.n) {
      const { rows: first } = await client.query(`SELECT left(b.owner, 8) AS prefix ${lostFrom} ORDER BY b.owner LIMIT 3`);
      problems.add(`cross-firm probe: ${lost.n} firm(s) that could be probed before can no longer be (${first.map(row => `firm ${row.prefix}`).join(", ")}${lost.n > 3 ? ", ..." : ""})`);
    }
  }

  const { rows: [coverage] } = await client.query(`SELECT (SELECT count(*)::int FROM ${FIRMS}) AS firms,
    (SELECT count(*)::int FROM ${FIRMS} WHERE bound) AS bound, (SELECT count(*)::int FROM ${JOBS} WHERE owner IS NULL) AS "unattributedJobs"`);
  const { real, pending } = splitPending(problems.list, pendingTables());
  // Findings past the cap have no message to sort by table, so they count as real ones: a step can't pass on them.
  const unseen = problems.total - problems.list.length;
  if (unseen) { real.add(`cross-firm probe: ${unseen} more finding(s) not listed`); real.count(unseen - 1); }
  return { problems: real.done(), pending: pending.done(), coverage, totals: { problems: real.total, pending: pending.total } };
}

const firmName = owner => `firm ${owner.slice(0, 8)}`;

/** A firm reading, changing or removing another firm's rows: never pending, whatever slice names the table (review Q11). */
export const ACCESS = / (?:reads|could update|could delete) \d+ row\(s\) another firm owns$/u;

/**
 * Findings sorted into real and pending (review Q11 A13.3): a finding on a table a pending slice still names is
 * pending, except a demonstrated cross-firm read, update or delete, which is always real.
 */
export function splitPending(list, waiting) {
  const relationOf = text => text.slice(0, text.indexOf(":"));
  const real = new Findings(), pending = new Findings();
  for (const text of list) {
    if (waiting.has(relationOf(text)) && !ACCESS.test(text)) pending.add(`${text} (pending ${waiting.get(relationOf(text))})`);
    else real.add(text);
  }
  return { real, pending };
}

/**
 * Pilot firms: each owner digest with a linked sign-in credential (its newest, whether or not its session is still
 * current), tenant = the practice tenant every linked firm shares. At most `limit`. For tests and diagnostics; the
 * probe reads the firms itself, in batches.
 */
export async function pilotFirms(client, { limit = 1000 } = {}) {
  const { rows } = await client.query(`
    SELECT DISTINCT ON (c.owner_digest) c.owner_digest::text AS owner, c.token_digest::text AS credential, $1::text AS "tenantId"
    FROM control_plane.identity_practice_credential c
    JOIN control_plane.practice_session p ON p.token_digest = c.token_digest
    ORDER BY c.owner_digest, p.created_at DESC, c.token_digest LIMIT $2`, [PRACTICE_TENANT, limit]);
  return rows.map(row => ({ ...row, name: firmName(row.owner) }));
}
