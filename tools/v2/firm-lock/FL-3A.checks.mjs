// FL-3A (migration 2385): firm A/B proof for material_requirement, rate_book_observation and
// activation_acceptance_operation_use, the first three FL-3 tables to take the firm lock.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

const tables = ["material_requirement", "rate_book_observation", "activation_acceptance_operation_use"];
const keyOf = { material_requirement: "id", rate_book_observation: "id", activation_acceptance_operation_use: "command_id" };
export const families = { "materials, rates and acceptance uses": tables.map(table => [`app.${table}`, "job_id"]) };
const migration = new URL("../../../packages/db/migrations/2385_v2_fl3_materials_rates_acceptance_firm_lock.sql", import.meta.url);

// One made-up row of each on a job. Parents are fresh ids: set-up runs with triggers (and so foreign keys) off.
function rows(job) {
  const command = randomUUID();
  return {
    material_requirement: { id: randomUUID(), job_id: job, scope_item_id: randomUUID(), sku_id: randomUUID(),
      quantity_decimal: "2", unit: "box", revision: 1 },
    rate_book_observation: { id: randomUUID(), job_id: job, scope_item_id: randomUUID(), source_scope_revision_id: randomUUID(),
      unit: "item", rate_principal_pence: 4200, currency: "GBP", tax_basis: "standard_rate_20", category: "Fictional FL-3A",
      effective_at: new Date().toISOString(), provenance: "entered" },
    activation_acceptance_operation_use: { command_id: command, authorization_id: randomUUID(), job_id: job, expected_job_revision: 1,
      actor_membership_id: randomUUID(), operation: "quote.acceptance.attest", semantic_key: `fl-3a:${command}`,
      payload_hash: createHash("sha256").update(command).digest("hex") },
  };
}

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;
  registerFirmChecks(helpers, "FL-3A", families);

  const insert = (query, tenant, table, row) => {
    const entries = Object.entries({ tenant_id: tenant, ...row });
    return query(`INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`,
      entries.map(([, value]) => value));
  };
  // Set-up and clean-up only: triggers are off so made-up parents are accepted.
  const adminTransaction = async work => {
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
  const seen = async (scope, table, ids) => (await withTenant(runtime, scope, db => db.$client.query(
    `SELECT ${keyOf[table]}::text AS id FROM app.${table} WHERE ${keyOf[table]} = ANY($1::uuid[]) ORDER BY 1`, [ids]))).rows.map(row => row.id);
  const policies = async () => (await admin.query(`SELECT c.relname AS table, p.polcmd AS command, p.polpermissive AS permissive,
      p.polroles::regrole[]::text[] AS roles, pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND p.polname = 'v2_practice_firm' AND c.relname = ANY($1) ORDER BY c.relname`, [tables])).rows;

  // Both firms hold a row of each, so no zero below rests on an empty table.
  async function withRows(work) {
    const context = await contexts();
    await helpers.acceptedJob("second-builder");
    const firms = [];
    for (const scope of [context.firmA, context.firmB]) {
      const { rows: [job] } = await withTenant(runtime, scope, db => db.$client.query(
        "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"));
      assert.ok(job, "each firm has a job of its own");
      firms.push({ scope, rows: rows(job.id) });
    }
    const tenant = context.firmA.tenantId;
    assert.equal(context.firmB.tenantId, tenant, "both firms share one tenant, so only the firm lock parts them");
    await adminTransaction(async client => {
      for (const firm of firms) for (const table of tables) await insert(client.query.bind(client), tenant, table, firm.rows[table]);
    });
    try {
      return await work({ context, tenant, firms, ids: table => firms.map(firm => firm.rows[table][keyOf[table]]) });
    } finally {
      await adminTransaction(async client => {
        for (const firm of firms) for (const table of tables) {
          const { rowCount } = await client.query(`DELETE FROM app.${table} WHERE tenant_id = $1 AND ${keyOf[table]} = $2`,
            [tenant, firm.rows[table][keyOf[table]]]);
          assert.equal(rowCount, 1, `${table}: exactly the fixture row is taken out`);
        }
      });
    }
  }

  test("FL-3A: with a row in both firms, each firm reads only its own materials, rates and acceptance uses", async () => {
    await withRows(async ({ context, firms, ids }) => {
      for (const table of tables) {
        for (const firm of firms) assert.deepEqual(await seen(firm.scope, table, ids(table)), [firm.rows[table][keyOf[table]]], `${table}: own row only`);
        assert.deepEqual(await seen(context.firmBReal, table, ids(table)), [], `${table}: firm B's real company reads neither`);
      }
    });
  });

  test("FL-3A: runtime keeps its grants, and a firm can add rows to its own job, never to another firm's (42501)", async () => {
    await withRows(async ({ context, tenant, firms: [firmA] }) => {
      const { rows: grants } = await admin.query(`SELECT t AS table, p AS privilege FROM unnest($1::text[]) t CROSS JOIN
        unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p WHERE has_table_privilege('jobguard_runtime', 'app.' || t, p) ORDER BY t, p`, [tables]);
      assert.deepEqual(grants, [
        { table: "activation_acceptance_operation_use", privilege: "SELECT" },
        { table: "material_requirement", privilege: "INSERT" }, { table: "material_requirement", privilege: "SELECT" },
        { table: "rate_book_observation", privilege: "INSERT" }, { table: "rate_book_observation", privilege: "SELECT" },
      ], "2385 changes no grant");
      // Triggers and foreign keys are off for the write, so the firm lock is the only thing that can refuse it.
      const rolledBack = new Error("FL-3A rollback");
      const writeAs = (scope, table, row) => withTenant(admin, scope, async db => {
        await db.$client.query("SET LOCAL session_replication_role = replica");
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        await insert(db.$client.query.bind(db.$client), tenant, table, row);
        throw rolledBack;
      });
      for (const table of ["material_requirement", "rate_book_observation"]) {
        const row = rows(firmA.rows[table].job_id)[table];
        await assert.rejects(writeAs(context.firmA, table, row), error => error === rolledBack, `${table}: firm A writes on its own job`);
        for (const other of [context.firmB, context.firmBReal]) {
          await assert.rejects(writeAs(other, table, row), error => error.code === "42501" && /row-level security/u.test(error.message),
            `${table}: another firm's write onto firm A's job is refused`);
        }
      }
    });
  });

  test("FL-3A: 2385 closes a real read over stored rows, changes none of them, and runs twice", async () => {
    await withRows(async ({ context, firms: [firmA], ids }) => {
      const stored = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, (await admin.query(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY r.${keyOf[table]}), '')) AS digest FROM app.${table} r`)).rows[0]])));
      const sql = readFileSync(migration, "utf8"), before = await stored(), locked = await policies();
      assert.equal(locked.length, tables.length);
      try {
        for (const table of tables) await admin.query(`DROP POLICY v2_practice_firm ON app.${table}`);
        for (const table of tables) {
          assert.ok((await seen(context.firmB, table, ids(table))).includes(firmA.rows[table][keyOf[table]]),
            `${table}: without the lock firm B reads firm A's row`);
        }
      } finally {
        await admin.query(sql);
      }
      for (const table of tables) {
        assert.ok(!(await seen(context.firmB, table, ids(table))).includes(firmA.rows[table][keyOf[table]]), `${table}: locked again`);
      }
      await admin.query(sql);
      assert.deepEqual(await policies(), locked);
      assert.deepEqual(await stored(), before);
    });
  });
}
