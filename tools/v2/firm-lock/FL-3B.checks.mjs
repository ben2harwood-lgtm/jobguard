// FL-3B (migration 2386): firm A/B proof for the other 26 FL-3 tables. Each firm reads and adds only its own rows;
// a session that is no firm's (an unbound runtime connection) and every role outside jobguard_runtime (definers,
// workers, the operator's tools) read exactly what they read before, so the lock hides only rows whose job app.job
// already hides from the same session.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";
import { firmLockCatalog, lockProblems } from "./guard.mjs";

const direct = [
  "late_source_import", "planned_work_revision", "property_constraint_fact", "readiness_decision", "readiness_snapshot",
  "scheduled_readiness_plan", "scheduled_readiness_proposal", "site_visit", "commercial_integrity_activity_fact",
  "commercial_integrity_value_fact", "contractor_party_binding", "counterparty_check", "discrepancy_finding_revision",
  "discrepancy_review_outcome", "goods_receipt", "landing_allocation", "landing_reversal", "purchase_order_draft",
  "purchase_order_manual_attestation", "purchase_order_placement", "purchase_order_revision", "receipt_line_allocation",
  "work_order", "work_order_line",
];
const indirect = ["work_order_revision", "import_row_receipt"];
const tables = [...direct, ...indirect];
// The column that names one fixture row; the rest of its key is the tenant (and job).
const keyOf = Object.fromEntries(tables.map(table => [table, "id"]));
Object.assign(keyOf, { late_source_import: "command_id", scheduled_readiness_plan: "task_id",
  scheduled_readiness_proposal: "proposal_key", import_row_receipt: "batch_id" });
export const families = {
  "planning and readiness": ["planned_work_revision", "readiness_decision", "readiness_snapshot", "scheduled_readiness_plan",
    "scheduled_readiness_proposal", "late_source_import"].map(table => [`app.${table}`, "job_id"]),
  "property and counterparty checks": ["property_constraint_fact", "counterparty_check"].map(table => [`app.${table}`, "job_id"]),
  "commercial integrity, discrepancies and landings": ["commercial_integrity_activity_fact", "commercial_integrity_value_fact",
    "discrepancy_finding_revision", "discrepancy_review_outcome", "landing_allocation", "landing_reversal", "receipt_line_allocation"]
    .map(table => [`app.${table}`, "job_id"]),
  "orders and goods receipts": ["purchase_order_draft", "purchase_order_revision", "purchase_order_manual_attestation",
    "purchase_order_placement", "goods_receipt"].map(table => [`app.${table}`, "job_id"]),
  "site visits and contractor work orders": [["app.site_visit", "job_id"], ["app.contractor_party_binding", "job_id"],
    ["app.work_order", "job_id"], ["app.work_order_line", "job_id"], ["app.work_order_revision", "work_order_id"],
    ["app.import_row_receipt", "work_order_id"]],
};
const migration = new URL("../../../packages/db/migrations/2386_v2_fl3_rest_firm_lock.sql", import.meta.url);

const hex = seed => createHash("sha256").update(String(seed)).digest("hex");
// A fixed past moment, so time checks (sent before received, retrieved equals the result's own time) hold.
const at = "2026-12-01T10:00:00.000Z", earlier = "2026-12-01T09:00:00.000Z";

// Only what each table's CHECKs pin; every other NOT NULL column with no default is filled by type (see fill below).
function overrides(job, tenant, linked) {
  const bytes = Buffer.from(`Fictional FL-3B late source ${linked.workOrder}`);
  const flood = { id: "synthetic-flood.v1", name: "Generated flood register (synthetic)" };
  const task = randomUUID(), planHash = hex(`plan:${task}`), proposalKey = hex(`proposal:${task}`);
  const scope = { tenantId: tenant, jobId: job, taskId: task };
  return {
    late_source_import: { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), stated_sent_at: earlier, source_received_at: at, receipt: {} },
    property_constraint_fact: { kind: "flood", source_id: flood.id, source_name: flood.name, retrieved_at: at,
      result: { kind: "flood", source: flood, retrievedAt: at, observedAt: null, fact: null, evaluatedAt: at, version: "prevention-result.v1",
        environment: "synthetic_demo", policyVersion: "prevention-staleness-reference.v1", referenceOnly: true, maximumAgeMinutes: 180,
        status: "unknown", reason: "missing" } },
    readiness_decision: { decision_kind: "due_review" },
    readiness_snapshot: { weather_state: "unknown", reasons: [] },
    scheduled_readiness_plan: { task_id: task, fact_revision: 1, plan_hash: planHash,
      payload: { version: "readiness-scheduled-plan.v1", synthetic: true, scope, factRevision: 1, status: "confirmed" } },
    scheduled_readiness_proposal: { task_id: task, proposal_key: proposalKey, plan_hash: planHash,
      payload: { version: "readiness-prevention-proposal.v1", scope, key: proposalKey, planHash, classification: "prevention",
        status: "proposal", feeEligible: false, programmeChanged: false, recoveryFeePence: 0 } },
    commercial_integrity_activity_fact: { activity_kind: "site_activity", synthetic: true, occurred_at: new Date(Date.parse(at) - Math.floor(Math.random() * 1e9)).toISOString() },
    commercial_integrity_value_fact: { value_kind: "quoted", synthetic: true },
    counterparty_check: { kind: "watch_start", watch_revision: 1, source_id: "synthetic-watch-command.v1", source_name: "Builder command (synthetic)" },
    discrepancy_finding_revision: { state: "none" },
    discrepancy_review_outcome: { outcome: "dismissed" },
    goods_receipt: { ordered_quantity: "0", delivered_quantity: "0", accepted_quantity: "0", rejected_quantity: "0", missing_quantity: "0" },
    landing_allocation: { gross_pence: 2, eligible_net_pence: 1 },
    purchase_order_placement: { status: "simulated" },
    purchase_order_revision: { recipient: "orders@fl3b.invalid", quantity_decimal: "1" },
    receipt_line_allocation: { rule: "explicit", gross_numerator: "1", gross_denominator: "1", net_numerator: "1", net_denominator: "1" },
    work_order: { id: linked.workOrder, reference: `FL3B-${linked.workOrder.slice(0, 8)}` },
    work_order_line: { work_order_id: linked.workOrder, revision_id: linked.revision, position: 0, quantity: "1", origin: "client_instruction" },
    work_order_revision: { id: linked.revision, work_order_id: linked.workOrder, status: "ordered", priority: "routine", diff: {},
      adjustment_numerator: 1, adjustment_denominator: 1, row_number: 2 },
    import_row_receipt: { work_order_id: linked.workOrder, revision_id: linked.revision, outcome: "created", row_number: 2 },
  };
}

function fill(type, column) {
  if (type === "uuid") return randomUUID();
  if (type === "character(64)") return hex(randomUUID());
  if (type === "character(3)") return "GBP";
  if (/^(integer|bigint|smallint|numeric)/u.test(type)) return 1;
  if (type === "boolean") return true;
  if (type === "date") return at.slice(0, 10);
  if (type.startsWith("timestamp")) return at;
  if (type === "jsonb") return {};
  if (type === "bytea") return Buffer.from("fl3b");
  return column === "sha256" || /hash$/u.test(column) ? hex(randomUUID()) : `Fictional FL-3B ${randomUUID().slice(0, 8)}`;
}

/**
 * One made-up row of each table on a job, given each table's NOT NULL columns with no default ([name, type] pairs):
 * every such column filled by type, then each table's CHECK-pinned values. The work order's revision, line and import
 * receipt name that job's work order (and revision), so the indirect locks have a parent to follow.
 */
export function fixtureRows(shape, job, tenant) {
  const linked = { workOrder: randomUUID(), revision: randomUUID() };
  const pinned = overrides(job, tenant, linked);
  return Object.fromEntries(tables.map(table => {
    const row = Object.fromEntries((shape[table] ?? []).filter(([name]) => name !== "tenant_id").map(([name, type]) => [name, fill(type, name)]));
    if (direct.includes(table)) row.job_id = job;
    return [table, { ...row, ...pinned[table] }];
  }));
}
export { tables as fl3bTables, keyOf as fl3bKeyOf };

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;
  registerFirmChecks(helpers, "FL-3B", families);

  let required;
  // Each table's NOT NULL columns that have no default, from the live catalog.
  const columns = async () => required ??= Object.fromEntries((await admin.query(`SELECT c.relname AS table,
      array_agg(a.attname::text ORDER BY a.attnum) AS names, array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum) AS types
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND a.attgenerated = ''
      AND NOT EXISTS (SELECT FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)
    GROUP BY c.relname`, [tables])).rows.map(row => [row.table, row.names.map((name, i) => [name, row.types[i]])]));

  const rowsFor = async (job, tenant) => fixtureRows(await columns(), job, tenant);
  const insert = (client, tenant, table, row) => {
    const entries = Object.entries({ tenant_id: tenant, ...row }).map(([key, value]) =>
      [key, value !== null && typeof value === "object" && !Buffer.isBuffer(value) ? JSON.stringify(value) : value]);
    return client.query(`INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`,
      entries.map(([, value]) => value));
  };
  // Set-up and clean-up only: triggers are off so made-up parents are accepted.
  const adminTransaction = async work => {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
  const keysQuery = table => `SELECT ${keyOf[table]}::text AS id FROM app.${table} WHERE ${keyOf[table]}::text = ANY($1::text[]) ORDER BY 1`;
  const seen = async (scope, table, ids) => (await withTenant(runtime, scope, db => db.$client.query(keysQuery(table), [ids])))
    .rows.map(row => row.id);
  // A runtime connection bound to no firm, or running as another role: what a worker, export or tool would use.
  const asRole = async (role, tenant, work) => {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  const policies = async () => (await admin.query(`SELECT c.relname AS table, p.polcmd AS command, p.polpermissive AS permissive,
      p.polroles::regrole[]::text[] AS roles, pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND p.polname = 'v2_practice_firm' AND c.relname = ANY($1) ORDER BY c.relname`, [tables])).rows;

  // Firm A, firm B and a job that is no firm's (no practice owner, not imported: app.job shows it to every session)
  // each hold a row of every table, so no zero below rests on an empty table.
  async function withRows(work) {
    const context = await contexts();
    await helpers.acceptedJob("second-builder");
    const tenant = context.firmA.tenantId;
    assert.equal(context.firmB.tenantId, tenant, "both firms share one tenant, so only the firm lock parts them");
    const firms = [];
    for (const [name, scope] of [["firm A", context.firmA], ["firm B", context.firmB]]) {
      const { rows: [job] } = await withTenant(runtime, scope, db => db.$client.query(
        "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"));
      assert.ok(job, `${name} has a job of its own`);
      firms.push({ name, scope, job: job.id });
    }
    const nobody = { name: "no firm", job: randomUUID() };
    for (const holder of [...firms, nobody]) holder.rows = await rowsFor(holder.job, tenant);
    await adminTransaction(async client => {
      const { rowCount } = await client.query(`INSERT INTO app.job SELECT r.* FROM app.job j,
        LATERAL jsonb_populate_record(j, jsonb_build_object('id', $1::uuid, 'practice_session_digest', NULL, 'practice_scenario', NULL)) r
        WHERE (j.tenant_id, j.id) = ($2, $3) AND j.provenance::text <> 'imported'`, [nobody.job, tenant, firms[0].job]);
      assert.equal(rowCount, 1, "a copy of firm A's job with no practice owner");
      for (const holder of [...firms, nobody]) for (const table of tables) await insert(client, tenant, table, holder.rows[table]);
    });
    const holders = [...firms, nobody];
    try {
      return await work({ context, tenant, firms, nobody, holders, ids: table => holders.map(holder => String(holder.rows[table][keyOf[table]])) });
    } finally {
      await adminTransaction(async client => {
        for (const holder of holders) for (const table of [...tables].reverse()) {
          const { rowCount } = await client.query(`DELETE FROM app.${table} WHERE tenant_id = $1 AND ${keyOf[table]}::text = $2`,
            [tenant, String(holder.rows[table][keyOf[table]])]);
          assert.equal(rowCount, 1, `${table}: exactly the fixture row is taken out`);
        }
        await client.query("DELETE FROM app.job WHERE (tenant_id, id) = ($1, $2)", [tenant, nobody.job]);
      });
    }
  }
  const own = (holder, table) => String(holder.rows[table][keyOf[table]]);

  test("FL-3B: with a row in both firms, each firm reads only its own rows of all 26 tables", async () => {
    await withRows(async ({ context, firms, nobody, ids }) => {
      // A job that is no firm's: today app.job shows it to every firm, and 2389 (#1794) hides it from all of them. Either
      // way a firm reads its row exactly when it can read that job.
      const seesNobody = {};
      for (const firm of firms) seesNobody[firm.name] = (await withTenant(runtime, firm.scope, db => db.$client.query(
        "SELECT count(*)::int AS n FROM app.job WHERE id = $1", [nobody.job]))).rows[0].n === 1;
      for (const table of tables) {
        for (const firm of firms) {
          const expected = [own(firm, table), ...(seesNobody[firm.name] ? [own(nobody, table)] : [])].sort();
          assert.deepEqual(await seen(firm.scope, table, ids(table)), expected, `${table}: ${firm.name} reads its own row, and the no-firm row only if it reads that job`);
        }
        assert.deepEqual(await seen(context.firmBReal, table, ids(table)), [], `${table}: firm B's real company, in its own tenant, reads none of them`);
      }
    });
  });

  test("FL-3B: a reader that is no firm's loses nothing app.job doesn't already hide from it, and other roles lose nothing", async t => {
    await withRows(async ({ context, tenant, holders, ids }) => {
      const jobIds = holders.map(holder => holder.job);
      // Every session that is not a firm's: the lock may hide a row only if app.job hides that row's job from it too.
      // (In the V2 database an unbound runtime connection reads no row of the practice tenant at all, lock or not.)
      const unbound = await asRole("jobguard_runtime", tenant, async client => {
        const jobs = new Set((await client.query("SELECT id::text FROM app.job WHERE id = ANY($1::uuid[])", [jobIds])).rows.map(row => row.id));
        const out = {};
        for (const table of tables) out[table] = { jobs, rows: (await client.query(keysQuery(table), [ids(table)])).rows.map(row => row.id) };
        return out;
      });
      for (const table of tables) {
        const { jobs, rows } = unbound[table];
        // A work order's revision and import receipt follow the work order's job, which is the holder's job.
        const expected = holders.filter(holder => jobs.has(holder.job)).map(holder => own(holder, table)).sort();
        assert.deepEqual(rows, expected, `${table}: an unbound runtime session reads exactly the rows whose job it can see`);
      }
      // Definers run as jobguard_migration (or jobguard_command_writer), and a worker or tool on the runtime login with
      // no firm is an unbound runtime session. For each, every row it reads is the same with the lock and without it.
      for (const role of ["jobguard_runtime", "jobguard_migration", "jobguard_command_writer"]) {
        const readable = (await admin.query(`SELECT coalesce(array_agg(t ORDER BY t), '{}') AS t FROM unnest($1::text[]) t
          WHERE has_table_privilege($2, 'app.' || t, 'SELECT')`, [tables, role])).rows[0].t;
        const client = await admin.connect();
        try {
          await client.query("BEGIN");
          const readAll = async () => {
            await client.query(`SET LOCAL ROLE ${role}`);
            await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
            const out = {};
            for (const table of readable) out[table] = (await client.query(`SELECT to_jsonb(r)::text AS row FROM app.${table} r ORDER BY 1`)).rows.map(row => row.row);
            await client.query("RESET ROLE");
            return out;
          };
          const locked = await readAll();
          for (const table of tables) await client.query(`DROP POLICY v2_practice_firm ON app.${table}`);
          assert.deepEqual(await readAll(), locked, `${role} with no firm reads the same rows with and without 2386's lock`);
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }
      // A definer called from firm A's own request runs as its owner with firm A's binding in place: what it reads of
      // the three fixture rows is the same with the lock and without it (the lock is not what decides for it).
      for (const role of ["jobguard_migration", "jobguard_command_writer"]) {
        const readable = (await admin.query(`SELECT coalesce(array_agg(t ORDER BY t), '{}') AS t FROM unnest($1::text[]) t
          WHERE has_table_privilege($2, 'app.' || t, 'SELECT')`, [tables, role])).rows[0].t;
        const unlocked = new Error("FL-3B definer rollback");
        let locked, open;
        await assert.rejects(withTenant(admin, context.firmA, async db => {
          const readAll = async () => {
            await db.$client.query(`SET LOCAL ROLE ${role}`);
            const out = {};
            for (const table of readable) out[table] = (await db.$client.query(keysQuery(table), [ids(table)])).rows.map(row => row.id);
            await db.$client.query("RESET ROLE");
            return out;
          };
          locked = await readAll();
          for (const table of tables) await db.$client.query(`DROP POLICY v2_practice_firm ON app.${table}`);
          open = await readAll();
          throw unlocked;
        }), error => error === unlocked);
        assert.deepEqual(locked, open, `a ${role} definer in firm A's request reads the same rows with and without 2386's lock`);
        const across = readable.filter(table => locked[table].length === 3);
        t.diagnostic(`${role} definer in firm A's request reads all three firms' rows of ${across.length} of ${readable.length} readable tables`);
      }
      const { rows: [{ inside }] } = await admin.query(`WITH RECURSIVE m(r) AS (SELECT 'jobguard_runtime'::regrole::oid
          UNION SELECT a.member FROM pg_auth_members a JOIN m ON a.roleid = m.r)
        SELECT coalesce(array_agg(DISTINCT p.oid::regprocedure::text ORDER BY p.oid::regprocedure::text), '{}') AS inside
        FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
        WHERE p.prosecdef AND NOT o.rolsuper AND p.proowner IN (SELECT r FROM m) AND p.prosrc ~ $1`, [`\\m(${tables.join("|")})\\M`]);
      assert.deepEqual(inside, [], "no definer that names one of these tables runs as a role the lock applies to");
      for (const row of await policies()) assert.deepEqual(row.roles, ["jobguard_runtime"], `${row.table}: the lock names jobguard_runtime only`);
    });
  });

  test("FL-3B: runtime keeps its grants, and a firm can add rows to its own job, never to another firm's (42501)", async () => {
    await withRows(async ({ context, tenant, firms: [firmA] }) => {
      const { rows: grants } = await admin.query(`SELECT t AS table, string_agg(p, ',' ORDER BY p) AS privileges FROM unnest($1::text[]) t
        CROSS JOIN unnest(ARRAY['DELETE','INSERT','SELECT','UPDATE']) p WHERE has_table_privilege('jobguard_runtime', 'app.' || t, p)
        GROUP BY t ORDER BY t`, [tables]);
      const insertable = ["commercial_integrity_activity_fact", "commercial_integrity_value_fact", "counterparty_check",
        "discrepancy_finding_revision", "discrepancy_review_outcome", "goods_receipt", "planned_work_revision", "property_constraint_fact",
        "purchase_order_draft", "purchase_order_manual_attestation", "purchase_order_placement", "purchase_order_revision",
        "readiness_decision", "readiness_snapshot", "scheduled_readiness_plan", "scheduled_readiness_proposal"];
      assert.deepEqual(grants, [...tables].sort().map(table => ({ table, privileges: insertable.includes(table) ? "INSERT,SELECT" : "SELECT" })),
        "2386 changes no grant");
      // Triggers and foreign keys are off for the write, so the firm lock is the only thing that can refuse it.
      const rolledBack = new Error("FL-3B rollback");
      const writeAs = (scope, table, row) => withTenant(admin, scope, async db => {
        await db.$client.query("SET LOCAL session_replication_role = replica");
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        await insert(db.$client, tenant, table, row);
        throw rolledBack;
      });
      for (const table of insertable) {
        const row = (await rowsFor(firmA.job, tenant))[table];
        await assert.rejects(writeAs(context.firmA, table, row), error => error === rolledBack, `${table}: firm A writes on its own job`);
        for (const other of [context.firmB, context.firmBReal]) {
          await assert.rejects(writeAs(other, table, row), error => error.code === "42501" && /row-level security/u.test(error.message),
            `${table}: another firm's write onto firm A's job is refused`);
        }
      }
    });
  });

  test("FL-3B: 2386 closes a real read over stored rows, changes none of them, and runs twice", async () => {
    await withRows(async ({ context, firms: [firmA], ids }) => {
      const stored = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, (await admin.query(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY r::text), '')) AS digest FROM app.${table} r`)).rows[0]])));
      const sql = readFileSync(migration, "utf8"), before = await stored(), locked = await policies();
      assert.equal(locked.length, tables.length);
      try {
        for (const table of tables) await admin.query(`DROP POLICY v2_practice_firm ON app.${table}`);
        for (const table of tables) {
          assert.ok((await seen(context.firmB, table, ids(table))).includes(own(firmA, table)), `${table}: without the lock firm B reads firm A's row`);
        }
      } finally {
        await admin.query(sql);
      }
      for (const table of tables) assert.ok(!(await seen(context.firmB, table, ids(table))).includes(own(firmA, table)), `${table}: locked again`);
      await admin.query(sql);
      assert.deepEqual(await policies(), locked);
      assert.deepEqual(await stored(), before);
    });
  });

  // Codex S3-P1-1: a refused import row names no revision, and often no work order. The repository shows it to
  // tenant-wide importers and to the member who recorded the batch, and builds the batch counts from it.
  test("FL-3B: refused import rows keep their readers outside the shared tenant, and no firm reads one inside it", async () => {
    const { firmA, firmB, firmBReal } = await contexts();
    const shared = firmA.tenantId, own = firmBReal.tenantId;
    assert.notEqual(own, shared, "firm B's real company has a tenant of its own");
    const shape = await columns();
    const { rows: [{ id: sourceJob }] } = await withTenant(runtime, firmA, db => db.$client.query(
      "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"));
    // A contractor-style job in the company's own tenant, with a work order, a revision and three receipts:
    // created, refused with no work order, refused naming the work order.
    // In the shared tenant the receipts sit on firm A's own job; in the company's tenant on a job planted there.
    const plant = async (tenant, existing) => {
      const job = existing ?? randomUUID(), rows = fixtureRows(shape, job, tenant), batch = rows.import_row_receipt.batch_id;
      const receipts = [
        { ...rows.import_row_receipt, row_number: 2 },
        { batch_id: batch, row_number: 3, outcome: "rejected", error_code: "FL_THREE_B_REFUSED", work_order_id: null, revision_id: null },
        { batch_id: batch, row_number: 4, outcome: "rejected", error_code: "FL_THREE_B_REFUSED", work_order_id: rows.work_order.id, revision_id: null },
      ];
      await adminTransaction(async client => {
        if (!existing) {
          const { rowCount } = await client.query(`INSERT INTO app.job SELECT r.* FROM app.job j,
            LATERAL jsonb_populate_record(j, jsonb_build_object('id', $1::uuid, 'tenant_id', $2::uuid, 'practice_session_digest', NULL, 'practice_scenario', NULL)) r
            WHERE j.id = $3`, [job, tenant, sourceJob]);
          assert.equal(rowCount, 1);
        }
        for (const table of ["work_order", "work_order_revision"]) await insert(client, tenant, table, rows[table]);
        for (const receipt of receipts) await insert(client, tenant, "import_row_receipt", receipt);
      });
      return { job, batch, rows };
    };
    const remove = ({ job, batch, rows }, tenant) => adminTransaction(async client => {
      await client.query("DELETE FROM app.import_row_receipt WHERE tenant_id = $1 AND batch_id = $2", [tenant, batch]);
      await client.query("DELETE FROM app.work_order_revision WHERE tenant_id = $1 AND id = $2", [tenant, rows.work_order_revision.id]);
      await client.query("DELETE FROM app.work_order WHERE tenant_id = $1 AND id = $2", [tenant, rows.work_order.id]);
      if (job !== sourceJob) await client.query("DELETE FROM app.job WHERE tenant_id = $1 AND id = $2", [tenant, job]);
    });
    const receiptsSeen = async (scope, batch) => (await withTenant(runtime, scope, db => db.$client.query(
      "SELECT row_number, outcome FROM app.import_row_receipt WHERE batch_id = $1 ORDER BY row_number", [batch]))).rows
      .map(row => `${row.row_number}:${row.outcome}`);
    const elsewhere = await plant(own), inside = await plant(shared, sourceJob);
    try {
      const all = ["2:created", "3:rejected", "4:rejected"];
      assert.deepEqual(await receiptsSeen(firmBReal, elsewhere.batch), all, "a company's own tenant reads all three receipts, so its batch counts hold");
      assert.deepEqual(await receiptsSeen(firmA, inside.batch), ["2:created"], "in the shared tenant firm A reads the receipt of its own work order, and no refused row");
      assert.deepEqual(await receiptsSeen(firmB, inside.batch), [], "firm B reads none of firm A's");
      // The same rows with and without the lock, in the company's own tenant.
      const unlocked = new Error("FL-3B rollback");
      let open;
      await assert.rejects(withTenant(admin, firmBReal, async db => {
        await db.$client.query("DROP POLICY v2_practice_firm ON app.import_row_receipt");
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        open = (await db.$client.query("SELECT row_number, outcome FROM app.import_row_receipt WHERE batch_id = $1 ORDER BY row_number",
          [elsewhere.batch])).rows.map(row => `${row.row_number}:${row.outcome}`);
        throw unlocked;
      }), error => error === unlocked);
      assert.deepEqual(open, all);
    } finally {
      await remove(elsewhere, own);
      await remove(inside, shared);
    }
  });

  test("FL guard: an indirect lock may leave an empty nullable parent key to its tenant, outside the shared tenant only", async () => {
    const catalog = await firmLockCatalog(admin);
    const locked = new Set(catalog.filter(row => row.firm_policy).map(row => row.relation));
    const jobBound = new Set(catalog.map(row => row.relation));
    const row = catalog.find(entry => entry.relation === "app.import_row_receipt");
    const check = using => lockProblems({ ...row, firm_policy: { ...row.firm_policy, using } }, locked, jobBound);
    assert.deepEqual(lockProblems(row, locked, jobBound), [], "the real 2386 policy passes");
    assert.deepEqual(row.key_not_null, { batch_id: true, revision_id: false, tenant_id: true, work_order_id: false });
    const real = row.firm_policy.using;
    const shared = "'11111111-1111-4111-8111-111111111111'::uuid";
    assert.ok(check(real.replace("(revision_id IS NULL)", "(batch_id IS NULL)")).some(text => /batch_id is not one/u.test(text)), "only a nullable key");
    assert.ok(check(real.replace(`(tenant_id <> ${shared})`, "true")).some(text => /not only mandatory/u.test(text)), "the empty arm must be the tenant test, not true");
    assert.ok(check(real.replace(`<> ${shared}`, `= ${shared}`)).some(text => /not only mandatory/u.test(text)), "and must exclude the shared tenant");
    const orderOnly = `CASE WHEN (revision_id IS NULL) THEN (tenant_id <> ${shared}) ELSE (EXISTS ( SELECT FROM app.work_order w
      WHERE ((w.tenant_id = import_row_receipt.tenant_id) AND (w.id = import_row_receipt.work_order_id)))) END`;
    assert.ok(check(orderOnly).some(text => /work_order_revision\(tenant_id, work_order_id, revision_id\)/u.test(text)),
      "every other row must still join every job-bound parent");
  });
}
