// SUP-LOCK (migration 2356): firm A/B proof for the supplier document and fact tables.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { SupplierDocumentRepository, practiceMaterialPool } from "../../../packages/db/dist/index.js";
import { registerFirmChecks } from "./checks-lib.mjs";

const tables = ["supplier_document", "supplier_document_version", "supplier_document_intake", "supplier_fact_proposal", "supplier_fact_revision"];
export const families = { "supplier documents": tables.map(table => [`app.${table}`, "job_id"]) };
const migration = new URL("../../../packages/db/migrations/2356_v2_supplier_document_firm_lock.sql", import.meta.url);

// One made-up bill on a job: its document, first version, intake, read figures and confirmed figures.
function bill(job) {
  const [document, version, proposal] = [randomUUID(), randomUUID(), randomUUID()];
  const hash = createHash("sha256").update(document).digest("hex");
  return {
    supplier_document: { id: document, job_id: job, supplier_context: "Fictional SUP-LOCK merchant", document_type: "invoice",
      document_number: `SUP-${document.slice(0, 8)}`, content_hash: hash, status: "ready" },
    supplier_document_version: { id: version, job_id: job, document_id: document, version: 1, media_type: "text/plain", byte_length: 10,
      content_hash: hash, page_count: 1 },
    supplier_document_intake: { id: randomUUID(), job_id: job, document_id: document, fixture_id: "sup-lock", channel: "picker", result: "ready" },
    supplier_fact_proposal: { id: proposal, job_id: job, document_id: document, document_version_id: version, revision: 1,
      parser_version: "fixture.v1", source_hash: hash, document_type: "invoice", quantity_decimal: "1", unit_price_pence: 4599, net_pence: 4599,
      source_page: 1, span_start: 0, span_end: 1, source_region: "line 1", issues: "[]" },
    supplier_fact_revision: { id: randomUUID(), job_id: job, document_id: document, proposal_id: proposal, command_id: randomUUID(), revision: 1,
      actor_ref: "system:sup-lock-fixture", document_type: "invoice", quantity_decimal: "1", unit_price_pence: 4599, net_pence: 4599,
      origin: "source", payload_hash: hash },
  };
}

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts, liveJob } = helpers;
  registerFirmChecks(helpers, "FL-SUP", families);

  const insert = (query, tenant, table, row) => {
    const entries = Object.entries({ tenant_id: tenant, ...row });
    return query(`INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`,
      entries.map(([, value]) => value));
  };
  // Set-up and clean-up only: the live-job guards need a practice session, so the seed admin turns triggers off.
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
    `SELECT id FROM app.${table} WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]))).rows.map(row => row.id);
  const policies = async () => (await admin.query(`SELECT c.relname AS table, p.polcmd AS command, p.polpermissive AS permissive,
      p.polroles::regrole[]::text[] AS roles, pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND p.polname = 'v2_practice_firm' AND c.relname = ANY($1) ORDER BY c.relname`, [tables])).rows;

  // Both firms hold a bill, so no zero below rests on an empty table.
  async function withBills(work) {
    const context = await contexts();
    await helpers.acceptedJob("second-builder");
    const firms = [];
    for (const scope of [context.firmA, context.firmB]) {
      const { rows: [job] } = await withTenant(runtime, scope, db => db.$client.query(
        "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"));
      assert.ok(job, "each firm has a job of its own");
      firms.push({ scope, rows: bill(job.id) });
    }
    const tenant = context.firmA.tenantId;
    assert.equal(context.firmB.tenantId, tenant, "both firms share one tenant, so only the firm lock parts them");
    await adminTransaction(async client => {
      for (const firm of firms) for (const table of tables) await insert(client.query.bind(client), tenant, table, firm.rows[table]);
    });
    try {
      return await work({ context, tenant, firms, ids: table => firms.map(firm => firm.rows[table].id) });
    } finally {
      await adminTransaction(async client => {
        for (const firm of firms) for (const table of [...tables].reverse()) {
          const { rowCount } = await client.query(`DELETE FROM app.${table} WHERE tenant_id = $1 AND id = $2`, [tenant, firm.rows[table].id]);
          assert.equal(rowCount, 1, `${table}: exactly the fixture row is taken out`);
        }
      });
    }
  }

  test("FL-SUP: with a bill in both firms, each firm reads only its own supplier rows", async () => {
    await withBills(async ({ context, firms, ids }) => {
      for (const table of tables) {
        for (const firm of firms) assert.deepEqual(await seen(firm.scope, table, ids(table)), [firm.rows[table].id], `${table}: own row only`);
        assert.deepEqual(await seen(context.firmBReal, table, ids(table)), [], `${table}: firm B's real company reads neither`);
      }
    });
  });

  test("FL-SUP: a firm can add supplier rows to its own job, never to another firm's (42501)", async () => {
    await withBills(async ({ context, tenant, firms: [firmA] }) => {
      const { rows: grants } = await admin.query(`SELECT t AS table, p AS privilege FROM unnest($1::text[]) t CROSS JOIN
        unnest(ARRAY['INSERT','UPDATE','DELETE']) p WHERE has_table_privilege('jobguard_runtime', 'app.' || t, p) ORDER BY t`, [tables]);
      assert.deepEqual(grants, [...tables].sort().map(table => ({ table, privilege: "INSERT" })), "runtime can only insert into the five");
      // Triggers and foreign keys are off for the write, so the firm lock is the only thing that can refuse it.
      const rolledBack = new Error("SUP-LOCK rollback");
      const writeAs = (scope, table, row) => withTenant(admin, scope, async db => {
        await db.$client.query("SET LOCAL session_replication_role = replica");
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        await insert(db.$client.query.bind(db.$client), tenant, table, row);
        throw rolledBack;
      });
      for (const table of tables) {
        const row = bill(firmA.rows[table].job_id)[table];
        await assert.rejects(writeAs(context.firmA, table, row), error => error === rolledBack, `${table}: firm A writes on its own job`);
        for (const other of [context.firmB, context.firmBReal]) {
          await assert.rejects(writeAs(other, table, row), error => error.code === "42501" && /row-level security/u.test(error.message),
            `${table}: another firm's write onto firm A's job is refused`);
        }
      }
    });
  });

  // One runtime connection whose own transactions become savepoints of one that is always rolled back, so the app's
  // commands run unchanged, with every trigger, foreign key and policy on, and leave nothing behind.
  async function rolledBackPool(work) {
    const client = await runtime.connect();
    const asSavepoint = { BEGIN: "SAVEPOINT sup_lock", COMMIT: "RELEASE SAVEPOINT sup_lock", ROLLBACK: "ROLLBACK TO SAVEPOINT sup_lock" };
    const query = (sql, values) => client.query(asSavepoint[sql] ?? sql, values);
    try {
      await client.query("BEGIN");
      return await work({ connect: async () => ({ query, release: () => undefined }), query });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  test("FL-SUP: with every guard on, the app saves and confirms a bill on a firm's own job, and refuses another firm's", async () => {
    const [own, other] = [await liveJob("builder"), await liveJob("second-builder")];
    const intake = expectedRevision => ({ version: "supplier-document-intake.v1", commandId: randomUUID(), fixtureId: "materials-B-invoice", channel: "picker", expectedRevision });
    const counts = async (pool, scope, job) => withTenant(pool, scope, async db => Object.fromEntries(await Promise.all(tables.map(async table =>
      [table, (await db.$client.query(`SELECT count(*)::int AS n FROM app.${table} WHERE job_id = $1`, [job])).rows[0].n]))));
    for (const firm of [own, other]) await rolledBackPool(async base => {
      const pool = practiceMaterialPool(base, firm.digest), repository = new SupplierDocumentRepository(pool);
      await repository.intake(firm.context, firm.jobId, intake(0));
      const { rows: [document] } = await withTenant(pool, firm.context, db => db.$client.query("SELECT id FROM app.supplier_document WHERE job_id = $1", [firm.jobId]));
      await repository.confirm(firm.context, firm.jobId, { version: "supplier-fact-correction.v1", commandId: randomUUID(), documentId: document.id,
        documentType: "invoice", quantity: "10", unitPricePence: 2500, netPence: 25000, disposition: "source_verified", expectedRevision: 0 });
      assert.deepEqual(await counts(pool, firm.context, firm.jobId), Object.fromEntries(tables.map(table => [table, 1])), "one row in each of the five");
      const theirs = firm === own ? other : own;
      // Refused before any supplier row is reached. With 2352 in place the live-job check doesn't find the other firm's job at all;
      // without it, the firm lock on the command's own claim refuses (42501). The next test proves that lock on the supplier rows directly.
      await assert.rejects(repository.intake(firm.context, theirs.jobId, intake(0)), error => error.code === "JOB_NOT_FOUND" || error.code === "42501");
    });
    assert.deepEqual(await counts(runtime, own.context, own.jobId), Object.fromEntries(tables.map(table => [table, 0])), "nothing was left behind");
  });

  test("FL-SUP: with every guard on, a row can't sit on another firm's job or point at another firm's bill", async () => {
    // Both jobs are live: the live-job guard fires before the policy, so a draft or closed job would be refused for that instead.
    const [own, other] = [await liveJob("builder"), await liveJob("second-builder")];
    await withBills(async ({ tenant, firms: [firmA] }) => {
      const mine = bill(other.jobId), theirs = firmA.rows;
      // Firm B's own bill goes in first, so each refusal below is about the one thing changed.
      const add = extra => rolledBackPool(base => withTenant(practiceMaterialPool(base, other.digest), other.context, async db => {
        for (const table of tables) await insert(db.$client.query.bind(db.$client), tenant, table, mine[table]);
        if (extra) await insert(db.$client.query.bind(db.$client), tenant, ...extra);
      }));
      await add();
      for (const table of tables) {
        await assert.rejects(add([table, bill(own.jobId)[table]]), error => error.code === "42501", `${table}: refused on firm A's job`);
      }
      // A second version or revision, so the only thing wrong with each row is the bill it points at.
      const pointing = {
        supplier_document_version: { document_id: theirs.supplier_document.id, version: 2 },
        supplier_document_intake: { document_id: theirs.supplier_document.id },
        supplier_fact_proposal: { document_id: theirs.supplier_document.id, document_version_id: theirs.supplier_document_version.id, revision: 2 },
        supplier_fact_revision: { document_id: theirs.supplier_document.id, proposal_id: theirs.supplier_fact_proposal.id, revision: 2 },
      };
      for (const [table, links] of Object.entries(pointing)) {
        await assert.rejects(add([table, { ...bill(other.jobId)[table], ...links }]), error => error.code === "23503", `${table}: own job, firm A's bill`);
      }
    });
  });

  test("FL-SUP: 2356 closes a real leak over stored rows, changes none of them, and runs twice", async () => {
    await withBills(async ({ context, firms: [firmA], ids }) => {
      const stored = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, (await admin.query(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY r.id), '')) AS digest FROM app.${table} r`)).rows[0]])));
      const sql = readFileSync(migration, "utf8"), before = await stored(), locked = await policies();
      assert.equal(locked.length, tables.length);
      try {
        for (const table of tables) await admin.query(`DROP POLICY v2_practice_firm ON app.${table}`);
        for (const table of tables) {
          assert.ok((await seen(context.firmB, table, ids(table))).includes(firmA.rows[table].id), `${table}: without the lock firm B reads firm A's row`);
        }
      } finally {
        await admin.query(sql);
      }
      for (const table of tables) assert.ok(!(await seen(context.firmB, table, ids(table))).includes(firmA.rows[table].id), `${table}: locked again`);
      await admin.query(sql);
      assert.deepEqual(await policies(), locked);
      assert.deepEqual(await stored(), before);
    });
  });
}
