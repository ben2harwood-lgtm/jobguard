// FL-5 (migration 2388): firm A/B proof for the last 30 job-bound tables: supplier matching, the bank feed, the
// things-to-check inbox, practice runs, made-up charges and evidence holds, one made-up row of each in each firm.
import { randomUUID } from "node:crypto";
import { registerFirmChecks } from "./checks-lib.mjs";
import { claimCommandIdentity } from "../../../packages/db/dist/index.js";
import { build, insert, registerRowProof } from "./row-proof.mjs";

const movement = { movement_key: "receipt-384" };

export const tables = {
  inbox_decision_revision: { lane: "advisory", source_references: [], status: "open" },
  inbox_finding_revision: { lane: "advisory" },
  inbox_metric_receipt: { rejection: "INVALID_METRICS_INPUT" },
  inbox_outcome_event: { event_kind: "created" },
  practice_exposure_schedule: { revision: 2_000_000, stages: [{}] },
  practice_feed_account: { provider: "none", consent_version: "practice-feed-consent.v1", consent_scope: "read_generated_movements" },
  practice_feed_command: { action: "connect" },
  practice_feed_event: { ...movement, event_kind: "pending", event_id: "pending-receipt-384", gross_pence: 38_400, state: "pending",
    identity: "identified", representation_id: "feed", version: "practice-feed-event.v1" },
  practice_feed_job_owner: {},
  practice_feed_receipt_match: { ...movement, matched_pence: 38_400 },
  practice_supplier_credit_case_binding: { cash_due_pence: 144_000, consumed_net_pence: 30_000 },
  practice_supplier_credit_review_payment: { movement_key: "supplier-payment-600", gross_pence: 60_000 },
  supplier_bill_supersession: {},
  supplier_credit_consumption: {},
  supplier_line_match_correction: { correction: { version: "supplier-line-correction.v1" } },
  supplier_line_match_snapshot: row => ({ facts: { version: "supplier-line-match-input.v1", environment: "synthetic_demo", tenantId: row.tenant_id, jobId: row.job_id } }),
  supplier_match_allocation: {},
  supplier_match_proposal: { state: "matched" },
  supplier_match_revision: {},
  sandbox_run: { scenario: "core-1000", status: "active", initial_clock_tick: 0 },
  simulated_settlement_event: row => ({ amount_pence: 7900, label: "simulated_not_collected", provider_event_id: row.id }),
  synthetic_obligation: { principal_pence: 7900, state: "owed_unpaid", label: "illustrative_only" },
  synthetic_recovery_receipt: row => ({ status: "pending", source_identity: row.id, reconciliation_identity: row.id }),
  worm_command: { action: "apply_hold", status: "queued" },
  worm_synthetic_version: {},
  sandbox_work: (_row, made) => ({ run_id: made.sandbox_run.id, adapter: "fake_quote_review" }),
  sandbox_adapter_receipt: (_row, made) => ({ run_id: made.sandbox_run.id, work_id: made.sandbox_work.id, adapter: "fake_quote_review", external_action_count: 0 }),
  sandbox_run_event: (_row, made) => ({ run_id: made.sandbox_run.id, kind: "created" }),
  worm_attempt: (_row, made) => ({ command_id: made.worm_command.id, outcome: "executing" }),
  northside_action_attribution: row => ({ source_kind: "upload", upload_id: row.source_id, tester_membership_id: row.actor_membership_id, classification: "demo_settings" }),
};

const keyOf = { sandbox_work: "run_id", sandbox_adapter_receipt: "run_id", sandbox_run_event: "run_id", worm_attempt: "command_id",
  northside_action_attribution: "source_id" };
export const families = { "supplier, bank feed, inbox and hold records": Object.keys(tables).map(table => [`app.${table}`, keyOf[table] ?? "job_id"]) };

export function register(helpers) {
  registerFirmChecks(helpers, "FL-5", families);
  // northside_action_attribution holds Enterprise practice runs only: 0167 refuses to write one in this database.
  registerCommandProof(helpers);
  registerRowProof(helpers, "FL-5", { migration: "2388_v2_fl5_supplier_inbox_worm_firm_lock.sql", tables, hidden: ["northside_action_attribution"] });
}

// Every store whose rows carry a watchdog command id: the row that holds it, and the command kind it belongs to.
const stores = {
  planned_work_revision: ["readiness.record"],
  readiness_decision: ["readiness.advance", { decision_kind: "due_review" }],
  discrepancy_finding_revision: ["things_to_check.evaluate", { state: "actionable" }],
  discrepancy_review_outcome: ["things_to_check.review", { outcome: "dismissed" }],
  supplier_bill_supersession: ["things_to_check.supersede"],
  supplier_match_revision: ["supplier_match.create"],
  supplier_fact_revision: ["supplier_document.confirm", { document_type: "invoice", origin: "source" }],
  inbox_outcome_event: ["inbox.dismiss", { event_kind: "dismissed" }],
  command_receipt: ["inbox.seed", { command_type: "inbox.seed", status: "processing" }],
  purchase_order_placement: ["purchase_order.place", { status: "simulated" }],
  evidence_upload: ["evidence.begin_upload", { state: "pending", retention_class: "transient_upload", expected_sha256: "a".repeat(64) }],
  job_work_state_event: ["WorkState.finish", { kind: "finished_on_site", version: "job-work-state-event.v1", actor_membership_id: randomUUID() }],
  job_link: ["WorkState.link", { link_kind: "post_lock_continuation" }],
  job_diary_entry: ["JobSource.diary", { entry_mode: "typed", notice_version: "job-diary-notice.v1", source_kind: "diary" }],
  customer_message_source: ["JobSource.customer_message", { source_kind: "customer_message" }],
};

function registerCommandProof({ test, assert, admin, runtime, withTenant, contexts, acceptedJob }) {
  test("FL-5: a command id held by one firm's stored row is refused to another firm", async () => {
    const { firmA, firmB } = await contexts();
    await acceptedJob("second-builder");
    const jobOf = async scope => (await withTenant(runtime, scope, db => db.$client.query(
      "SELECT id FROM app.job WHERE practice_session_digest IS NOT NULL ORDER BY id LIMIT 1"))).rows[0].id;
    const jobA = await jobOf(firmA), jobB = await jobOf(firmB), tenantId = firmA.tenantId;
    // Firm A's row is put in without its claim, as a row from before the claim table would be, and rolled
    // back after. Triggers stay off, so the claim meets the look-up and the keys only, not the live-job rules.
    const claim = async (scope, jobId, table, { fresh = false, answered = true, asked } = {}) => {
      const rolledBack = new Error("FL-5 rollback"), commandId = randomUUID(), [kind, values] = stores[table];
      const { [table]: made } = await build(admin, { [table]: values }, tenantId, jobA);
      const row = { ...made, ...(table === "evidence_upload" ? { id: commandId } : { command_id: commandId }),
        // Clear of the job's real rows, which count from 1.
        ...Object.fromEntries(["revision", "sequence"].filter(column => column in made).map(column => [column, 2_000_000])),
        ...(table === "command_receipt" && { semantic_key: `inbox.seed:${jobA}` }), ...(table === "job_link" && { predecessor_job_id: jobA }) };
      let answer;
      await withTenant(admin, scope, async db => {
        const client = db.$client;
        await client.query("SET LOCAL session_replication_role = replica");
        await insert(client, table, row);
        if (!answered) await client.query("DROP FUNCTION app.v2_watchdog_command_elsewhere(uuid, uuid)");
        await client.query("SET LOCAL ROLE jobguard_runtime");
        const seen = (await client.query(`SELECT count(*)::int AS n FROM app.${table} WHERE tenant_id = $1 AND ${table === "evidence_upload" ? "id" : "command_id"} = $2`, [tenantId, commandId])).rows[0].n;
        const told = asked && (await client.query(`SELECT array_agg(app.v2_watchdog_command_elsewhere($1, j) ORDER BY n) AS told
          FROM unnest($2::uuid[]) WITH ORDINALITY u(j, n)`, [commandId, asked])).rows[0].told;
        const outcome = await claimCommandIdentity(db, { tenantId, commandId: fresh ? randomUUID() : commandId, jobId, kind, requestHash: "a".repeat(64) })
          .catch(error => { if (error.code !== "IDEMPOTENCY_CONFLICT") throw error; return error.code; });
        answer = { seen, outcome, ...(told && { told }) };
        throw rolledBack;
      }).catch(error => { if (error !== rolledBack) throw error; });
      return answer;
    };
    const { rows: locked } = await admin.query(`SELECT c.relname AS table FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = 'app'::regnamespace AND p.polname = 'v2_practice_firm' AND c.relname = ANY($1)`, [Object.keys(stores)]);
    const hides = new Set(["command_receipt", ...locked.map(row => row.table)]); // command_receipt has a firm rule of its own
    for (const table of ["supplier_bill_supersession", "supplier_match_revision", "inbox_outcome_event"]) assert.ok(hides.has(table), `${table} is locked`);
    for (const table of Object.keys(stores)) {
      // A store still waiting for its own lock shows the row; the answer is the same either way.
      const seen = hides.has(table) ? 0 : 1;
      assert.deepEqual(await claim(firmB, jobB, table), { seen, outcome: "IDEMPOTENCY_CONFLICT" }, `${table}: firm A's id is refused to firm B`);
      assert.deepEqual(await claim(firmB, jobB, table, { fresh: true }), { seen, outcome: "new" }, `${table}: a fresh id is free`);
      assert.equal((await claim(firmA, jobA, table)).outcome, "new", `${table}: firm A's own command may claim its id`);
    }
    // Asked about a job of another firm, it says the same whether that job holds the id, another job does, or nobody.
    for (const table of ["supplier_match_revision", "job_diary_entry"]) {
      assert.deepEqual((await claim(firmB, jobB, table, { asked: [jobB, jobA, randomUUID()] })).told, [true, false, false], `${table}: firm B learns only that the id is taken`);
      assert.deepEqual((await claim(firmA, jobA, table, { asked: [jobA, jobB] })).told, [false, false]);
    }
    // The gap this closes: with the firm lock and no such answer, firm B took firm A's id.
    assert.deepEqual(await claim(firmB, jobB, "supplier_match_revision", { answered: false }), { seen: 0, outcome: "new" });
    // It answers yes or no for the bound tenant, and only runtime may ask.
    const { rows: [routine] } = await admin.query(`SELECT prosecdef, prorettype::regtype::text AS returns, pg_get_userbyid(proowner) AS owner, proacl::text AS acl
      FROM pg_proc WHERE oid = 'app.v2_watchdog_command_elsewhere(uuid,uuid)'::regprocedure`);
    assert.deepEqual([routine.prosecdef, routine.returns, routine.owner], [true, "boolean", "jobguard_migration"]);
    assert.ok(routine.acl.includes("jobguard_runtime=X/") && !/(^|[{,])=X\//u.test(routine.acl), "runtime may ask; PUBLIC may not");
  });
}
