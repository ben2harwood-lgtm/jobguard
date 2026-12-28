// FL-4 (migration 2387): firm A/B proof for the 35 money-back tables: cases, claims, allocations, fees, messages and
// follow-ups. The seeded pilot journeys write none of them, so every table gets a made-up row in each firm.
import { registerFirmChecks } from "./checks-lib.mjs";
import { registerRowProof } from "./row-proof.mjs";

const followUp = { due_after_ticks: 1, created_tick: 0, due_tick: 1, fixture_version: "recovery-follow-up-fixture.v1" };
const terms = { terms_version: "synthetic_recovery_fee_terms.v1", fee_policy_version: "reference_fee_policy_v3",
  eligibility_policy_version: "reference_recovery_eligibility_policy_v3", policy_status: "proposed" };
const money = { gross_pence: 120, eligible_net_pence: 100, tax_pence: 20 };

// The stored message text and its hash are checked against the row's own columns, so the database writes both.
async function message(row, _made, query) {
  const own = { case_type: "withheld_customer_payment", sender: "practice-builder@example.invalid",
    recipient: "practice-customer@example.invalid", policy_version: "practice-factual-message.v1" };
  const all = { ...row, ...own };
  const { rows: [made] } = await query(`SELECT text AS immutable_content, encode(sha256(convert_to(text, 'UTF8')), 'hex') AS content_hash
    FROM app.recovery_message_canonical_content($1::uuid,$2::uuid,$3,$4,$5,$6::uuid,$7,$8,$9,$10,$11,$12,$13,'["fictional source"]'::jsonb) AS text`,
  [all.case_id, all.job_id, all.case_type, all.case_revision, all.amount_pence, all.pack_id, all.pack_revision, all.manifest_hash,
    all.attachment_hash, all.sender, all.recipient, all.body, all.policy_version]);
  return { ...own, ...made };
}

async function termsApproval(row, _made, query) {
  const text = ["recovery-case-terms.v1", `caseId=${row.case_id}`, `termsVersion=${terms.terms_version}`, `feePolicyVersion=${terms.fee_policy_version}`,
    `eligibilityPolicyVersion=${terms.eligibility_policy_version}`, `policyStatus=${terms.policy_status}`].join("\n");
  return { ...terms, terms_hash: (await query("SELECT encode(sha256(convert_to($1, 'UTF8')), 'hex') AS hash", [text])).rows[0].hash };
}

export const tables = {
  managed_recovery_election: { service: "drafted_for_you", points: 5, terms_version: "managed-recovery.synthetic-terms.v1" },
  managed_recovery_pursuit: {},
  recovery_allocation_command: {},
  recovery_allocation_line_source: { rule: "explicit" },
  recovery_allocation_review: { action: "allocate" },
  recovery_approval: { kind: "eligibility", status: "approved" },
  recovery_attribution_command: {},
  recovery_attribution_reassessment: { cause: "money_changed" },
  recovery_attribution_revision: {},
  recovery_case: { state: "identified", case_type: "merchant_overcharge", book: "supplier_cost", source_type: "supplier_documents", source_refs: [] },
  recovery_case_allocation: money,
  recovery_case_allocation_reversal: row => ({ ...money, source_kind: "credit_note", credit_note_id: row.source_id }),
  recovery_case_event: { event_type: "opened" },
  recovery_case_terms_approval: termsApproval,
  recovery_claim_line: { kind: "principal", debtor_type: "business" },
  recovery_claim_revision: {},
  recovery_demo_selection: { scenario: "missing_evidence" },
  recovery_eligibility_revision: { citations: [], classification: "excluded", policy_version: "reference-d03.v1", status: "reviewed" },
  recovery_eligibility_v3_review: { fixture: "F14", policy_version: "reference_recovery_eligibility_policy_v3" },
  recovery_fee_derivation: row => ({ source_allocation_id: row.id }),
  recovery_fee_journal: { kind: "fee_obligation", debit_code: "fictional debit", credit_code: "fictional credit" },
  recovery_follow_up: followUp,
  recovery_follow_up_due: {},
  recovery_follow_up_event: { kind: "became_due" },
  recovery_follow_up_reminder: {},
  recovery_message: message,
  recovery_message_approval: {},
  recovery_message_event: { kind: "previewed" },
  recovery_message_sink: { recipient: "practice-customer@example.invalid", real_external_actions: 0 },
  recovery_payment_payer_mark: { state: "withdrawn" },
  recovery_review: { reason: "evidence_invalidated", status: "open" },
  recovery_timeline_run: { state: "waiting" },
  recovery_follow_up_advance: (_row, { recovery_follow_up: parent }) => ({ follow_up_id: parent.id, run_id: parent.run_id }),
  recovery_follow_up_owner: (_row, { recovery_follow_up: parent }) => ({ follow_up_id: parent.id, run_id: parent.run_id, owner_kind: "practice_fake_clock" }),
  recovery_timeline_signal: (_row, { recovery_timeline_run: parent }) => ({ follow_up_id: parent.follow_up_id }),
};

const byParent = new Set(["recovery_follow_up_advance", "recovery_follow_up_owner", "recovery_timeline_signal"]);
export const families = { "money-back records": Object.keys(tables).map(table => [`app.${table}`, byParent.has(table) ? "follow_up_id" : "job_id"]) };

export function register(helpers) {
  registerFirmChecks(helpers, "FL-4", families);
  registerRowProof(helpers, "FL-4", { migration: "2387_v2_fl4_recovery_firm_lock.sql", tables,
    // Runtime reads these three only with the practice job's own digest, on a job whose final account is locked.
    gated: ["recovery_attribution_command", "recovery_attribution_reassessment", "recovery_attribution_revision"] });
}
