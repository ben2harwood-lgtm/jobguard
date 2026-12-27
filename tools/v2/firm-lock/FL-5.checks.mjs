// FL-5 (migration 2388): firm A/B proof for the last 30 job-bound tables: supplier matching, the bank feed, the
// things-to-check inbox, practice runs, made-up charges and evidence holds, one made-up row of each in each firm.
import { registerFirmChecks } from "./checks-lib.mjs";
import { registerRowProof } from "./row-proof.mjs";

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
  registerRowProof(helpers, "FL-5", { migration: "2388_v2_fl5_supplier_inbox_worm_firm_lock.sql", tables, hidden: ["northside_action_attribution"] });
}
