// The A/B row proof for a slice whose tables the seeded journeys leave empty: one made-up row of every table on a job
// of each firm, read back through runtime, then the lock dropped to show the leak and put back by its own migration.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const hex = () => randomUUID().replaceAll("-", "").repeat(2);

/** Hands the caller an id for a column that isn't tenant, job or environment, by type. An override replaces it. */
function plain(name, type, now) {
  if (type === "uuid") return randomUUID();
  if (type === "uuid[]") return [randomUUID()];
  if (type === "jsonb") return {};
  if (type === "boolean") return true;
  if (type.startsWith("timestamp")) return now;
  if (type === "date") return now.slice(0, 10);
  if (type === "character(3)") return "GBP";
  if (/hash|digest|fingerprint/u.test(name)) return hex();
  if (/^(integer|bigint|numeric)/u.test(type)) return 1;
  return name === "environment" ? "synthetic_demo" : "fictional";
}

export const insert = async (client, table, row) => (await client.query(
  `INSERT INTO app.${table} (${Object.keys(row).join(",")}) SELECT ${Object.keys(row).join(",")}
     FROM jsonb_populate_record(NULL::app.${table}, $1::jsonb) RETURNING ctid::text AS at`, [JSON.stringify(row)])).rows[0].at;

/** One made-up row of each table on this job, parents first. See tables below. */
export async function build(admin, tables, tenant, job) {
  const names = Object.keys(tables);
  const { rows: columns } = await admin.query(`SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = 'app'::regnamespace AND c.relname = ANY($1) AND a.attnum > 0 AND a.attnotnull AND NOT a.attisdropped
    ORDER BY a.attnum`, [names]);
  const made = {}, now = new Date().toISOString();
  for (const table of names) {
    const row = Object.fromEntries(columns.filter(column => column.table === table).map(({ name, type }) =>
      [name, name === "tenant_id" ? tenant : name === "job_id" ? job : plain(name, type, now)]));
    const own = tables[table];
    made[table] = { ...row, ...(typeof own === "function" ? await own(row, made, admin.query.bind(admin)) : own) };
  }
  return made;
}

/**
 * tables: { name: overrides }, parents first. overrides is an object or (row, made, query) => object, where row holds
 * tenant_id and job_id and made the rows already built for this firm. A column left out is filled in by its type.
 * hidden: tables whose rows no firm may read in this database at all.
 * gated: tables whose own runtime policy already needs more than a sign-in, so a plain session reads no row either way.
 */
export function registerRowProof({ test, assert, admin, runtime, withTenant, contexts, acceptedJob }, slice, { migration, tables, hidden = [], gated = [] }) {
  const names = Object.keys(tables);
  const sql = readFileSync(new URL(`../../../packages/db/migrations/${migration}`, import.meta.url), "utf8");

  // Set-up and clean-up only: with triggers (and so foreign keys) off, a row's made-up parents are accepted.
  const setUp = async work => {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await work(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  // Which of the two fixture rows a session reads, by physical row: these tables share no key shape.
  const seen = async (scope, table, at) => (await withTenant(runtime, scope, db => db.$client.query(
    `SELECT ctid::text AS at FROM app.${table} WHERE ctid = ANY($1::tid[]) ORDER BY 1`, [at]))).rows.map(row => row.at);
  // The same as a queued worker job, which holds the tenant and no sign-in: all it sets is app.tenant_id.
  const seenQueued = async (tenant, table, at) => {
    const client = await runtime.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      return (await client.query(`SELECT ctid::text AS at FROM app.${table} WHERE ctid = ANY($1::tid[])`, [at])).rows.map(row => row.at);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  // The rows every other database role reads: owner routines, the worker's writers, the pilot's counters and reports.
  const others = async (scope, both) => {
    const { rows: readers } = await admin.query(`SELECT r.rolname AS role, t AS table FROM pg_roles r, unnest($1::text[]) t
      WHERE NOT r.rolsuper AND r.rolname LIKE 'jobguard%' AND r.rolname <> 'jobguard_runtime' AND has_table_privilege(r.oid, 'app.' || t, 'SELECT')
      ORDER BY 1, 2`, [names]);
    const read = {};
    for (const { role, table } of readers) {
      read[`${role} ${table}`] = await withTenant(admin, scope, async db => {
        await db.$client.query(`SET LOCAL ROLE ${role}`);
        return (await db.$client.query(`SELECT count(*)::int AS n FROM app.${table} WHERE ctid = ANY($1::tid[])`, [both(table)])).rows[0].n;
      }).catch(error => error.code);
    }
    return read;
  };
  const policies = async () => (await admin.query(`SELECT c.relname AS table, p.polcmd AS command, p.polpermissive AS permissive,
      p.polroles::regrole[]::text[] AS roles, pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'app'::regnamespace
      AND p.polname = 'v2_practice_firm' AND c.relname = ANY($1) ORDER BY c.relname`, [names])).rows;

  // Both firms hold a row of every table, so no zero below rests on an empty one.
  async function withRows(work) {
    const context = await contexts();
    await acceptedJob("second-builder");
    const tenant = context.firmA.tenantId, firms = [];
    assert.equal(context.firmB.tenantId, tenant, "both firms share one tenant, so only the firm lock parts them");
    for (const scope of [context.firmA, context.firmB]) {
      const { rows: [job] } = await withTenant(runtime, scope, db => db.$client.query(
        "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"));
      assert.ok(job, "each firm has a job of its own");
      firms.push({ scope, job: job.id, rows: await build(admin, tables, tenant, job.id), at: {} });
    }
    await setUp(async client => {
      for (const firm of firms) for (const table of names) firm.at[table] = await insert(client, table, firm.rows[table]);
    });
    try {
      return await work({ context, tenant, firms, both: table => firms.map(firm => firm.at[table]) });
    } finally {
      await setUp(async client => {
        for (const firm of firms) for (const table of [...names].reverse()) {
          const { rowCount } = await client.query(`DELETE FROM app.${table} WHERE ctid = $1::tid AND to_jsonb(${table}.*) @> $2::jsonb`,
            [firm.at[table], JSON.stringify({ tenant_id: tenant })]);
          assert.equal(rowCount, 1, `${table}: exactly the fixture row is taken out`);
        }
      });
    }
  }

  test(`${slice}: with a row in both firms, each firm reads only its own in all ${names.length} tables`, async () => {
    await withRows(async ({ context, firms, both }) => {
      for (const table of names) {
        for (const firm of firms) {
          assert.deepEqual(await seen(firm.scope, table, both(table)), hidden.includes(table) || gated.includes(table) ? [] : [firm.at[table]], `${table}: own row only`);
        }
        assert.deepEqual(await seen(context.firmBReal, table, both(table)), [], `${table}: firm B's real company reads neither`);
      }
    });
  });

  // A lock that empties a reader which rightly spans firms would fail silently, so this pins who the lock touches.
  test(`${slice}: only runtime sessions meet the lock; every other reader sees the same rows with it and without it`, async () => {
    const { rows: held } = await admin.query("SELECT rolname FROM pg_roles WHERE NOT rolsuper AND rolname <> 'jobguard_runtime' AND pg_has_role(oid, 'jobguard_runtime', 'USAGE')");
    assert.deepEqual(held, [], "no other login or owner role takes on runtime's policies");
    await withRows(async ({ context: { firmA }, tenant, both }) => {
      const locked = await others(firmA, both);
      const owner = names.filter(table => locked[`jobguard_migration ${table}`] === 2);
      assert.ok(owner.length > names.length / 2, `an owner routine still reads both firms' rows (${owner.length} tables)`);
      try {
        for (const table of names) await admin.query(`DROP POLICY v2_practice_firm ON app.${table}`);
        assert.deepEqual(await others(firmA, both), locked);
        // A queued worker job read none of these through runtime before the lock either, so the lock empties no worker:
        // they reach these tables only through owner routines.
        for (const table of names) assert.deepEqual(await seenQueued(tenant, table, both(table)), [], `${table}: without a sign-in nothing is read`);
      } finally {
        await admin.query(sql);
      }
    });
  });

  test(`${slice}: where runtime may add rows, a firm adds them to its own job and never to another firm's (42501)`, async () => {
    await withRows(async ({ context, firms: [firmA] }) => {
      const { rows } = await admin.query(`SELECT t AS table FROM unnest($1::text[]) t WHERE has_table_privilege('jobguard_runtime', 'app.' || t, 'INSERT')`, [names]);
      assert.ok(rows.length > 0);
      const { rows: changes } = await admin.query(`SELECT t FROM unnest($1::text[]) t WHERE has_table_privilege('jobguard_runtime', 'app.' || t, 'UPDATE,DELETE')`, [names]);
      assert.deepEqual(changes, [], "runtime changes or removes no row in this slice");
      // Triggers and foreign keys are off for the write, so the firm lock is the only thing that can refuse it.
      const rolledBack = new Error(`${slice} rollback`);
      // The fixture row makes way for itself, so no unique key is met first; the transaction rolls back.
      const writeAs = (scope, table, row) => withTenant(admin, scope, async db => {
        await db.$client.query("SET LOCAL session_replication_role = replica");
        await db.$client.query(`DELETE FROM app.${table} WHERE ctid = $1::tid`, [firmA.at[table]]);
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        await insert(db.$client, table, row);
        throw rolledBack;
      });
      for (const { table } of rows) {
        const row = firmA.rows[table];
        await assert.rejects(writeAs(context.firmA, table, row), error => error === rolledBack, `${table}: firm A writes on its own job`);
        for (const other of [context.firmB, context.firmBReal]) {
          await assert.rejects(writeAs(other, table, row), error => error.code === "42501" && /row-level security/u.test(error.message),
            `${table}: another firm's write onto firm A's job is refused`);
        }
      }
    });
  });

  test(`${slice}: ${migration.slice(0, 4)} closes a real read over stored rows in every table, changes none of them, and runs twice`, async () => {
    await withRows(async ({ context, firms: [firmA], both }) => {
      const stored = async () => Object.fromEntries(await Promise.all(names.map(async table => [table, (await admin.query(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY to_jsonb(r)::text), '')) AS digest FROM app.${table} r`)).rows[0]])));
      const before = await stored(), locked = await policies();
      assert.equal(locked.length, names.length);
      try {
        for (const table of names) await admin.query(`DROP POLICY v2_practice_firm ON app.${table}`);
        for (const table of names) {
          assert.equal((await seen(context.firmB, table, both(table))).includes(firmA.at[table]), !gated.includes(table), `${table}: without the lock firm B reads firm A's row`);
        }
      } finally {
        await admin.query(sql);
      }
      for (const table of names) {
        assert.ok(!(await seen(context.firmB, table, both(table))).includes(firmA.at[table]), `${table}: locked again`);
      }
      await admin.query(sql);
      assert.deepEqual(await policies(), locked);
      assert.deepEqual(await stored(), before);
    });
  });
}
