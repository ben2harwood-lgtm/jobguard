// Q36 / V2-FL-2. Registered by the full V2 seed suite, sharing its two sign-ins.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { clientContractDocumentV1, referenceApprovalRulesV1, renderBillingExport,
  normalizeBillingStatus, deriveUnambiguousBilling } from "../../../packages/core/dist/index.js";
import { FinalAccountCommandService, FeeIllustrationRepository, PracticeActivationRepository } from "../../../packages/db/dist/index.js";
import { registerFirmChecks } from "./checks-lib.mjs";

const job = table => [`app.${table}`, "job_id"];
export const families = {
  billing: ["billing_allocation_run", "billing_application_event", "billing_export_batch", "billing_export_delivery",
    "billing_export_line", "billing_fact", "billing_line_match", "billing_quarantine", "billing_status_import"].map(job),
  extras: ["closeout_answer", "extra_approval_outcome", "extra_approval_request", "extra_approval_revision_binding",
    "extra_approval_step_fact", "extra_client_link", "extra_duplicate_link", "extra_escalation_fact", "extra_event",
    "extra_order_line_link", "extra_origin", "extra_pack_artifact", "extra_pricing_basis", "extra_sor_revision"].map(job),
  "final account": ["final_account_draft", "final_account_invoice_binding", "final_account_invoiced_line",
    "final_account_line", "final_account_lock", "final_account_lock_check", "final_account_revision",
    "final_account_scope_disposition"].map(job),
  "fee and cap": ["cap_snapshot", "fee_illustration_source"].map(job),
  "client link closure": [["app.extra_client_link_closure", "link_id"]],
};
const hash = text => createHash("sha256").update(text).digest("hex");

// fixture: work_order_commit and the contractor billing/approval commands are fenced on V2.
// Only the seed admin connection inserts these synthetic rows; every read proof uses runtime.
// A normal draft job is bound to the contractor track in this fixture before entering live.
// Options for the mixed-job invoices: shared reuses another fixture's client contract (an invoice's lines all sit
// under one contract), and billed: false stops after the export, so its line is free for one invoice to match.
async function contractorFixture({ admin, withTenant }, context, digest, { shared = null, billed = true } = {}) {
  return withTenant(admin, context, async db => {
    const sql = (text, values) => db.$client.query(text, values);
    const { rows: [bound] } = await sql("SELECT app.current_actor() AS actor");
    const tenant = context.tenantId, actor = bound.actor, jobId = randomUUID();
    const put = async (table, values) => {
      const entries = Object.entries({ tenant_id: tenant, ...values });
      await sql(`INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`,
        entries.map(([, value]) => value));
    };
    const now = new Date().toISOString(), h = hash(jobId);
    await put("job", { id: jobId, title: "FL-2 fictional contractor fixture", status: "draft", provenance: "system_generated_quote",
      practice_session_digest: digest, practice_scenario: "capture" });
    // Desktop P2 on 539c9ffd: copy this firm's own fictional parties, never another firm's customer, payer or site.
    const party = randomUUID();
    const { rows: [sourceParty] } = await sql(`SELECT to_jsonb(b) AS row FROM app.job_party_binding b
      JOIN app.job j ON (j.tenant_id,j.id)=(b.tenant_id,b.job_id) WHERE b.tenant_id=$1 AND j.practice_session_digest=$2
      ORDER BY b.id LIMIT 1`, [tenant, digest]);
    if (!sourceParty) throw new Error("FL-2 requires the firm's own seeded fictional parties");
    await sql("INSERT INTO app.job_party_binding SELECT * FROM jsonb_populate_record(NULL::app.job_party_binding,$1)",
      [{ ...sourceParty.row, id: party, job_id: jobId, revision: 0, command_id: null, provenance: "backfilled_synthetic_fixture" }]);
    await put("job_party_current", { job_id: jobId, binding_id: party });
    await sql("UPDATE app.job SET status='live' WHERE tenant_id=$1 AND id=$2", [tenant, jobId]);
    await put("job_commercial_track", { job_id: jobId, job_track: "contractor", environment: "synthetic_demo", provenance: "work_order_import" });
    const command = async (type, semantic = randomUUID()) => {
      const id = randomUUID();
      await put("command_receipt", { command_id: id, command_type: type, semantic_key: semantic,
        request_hash: h, status: "processing", actor_membership_id: actor });
      return id;
    };
    const { client, contract, rule, contractVersion } = shared ?? { client: randomUUID(), contract: randomUUID(), rule: randomUUID(),
      contractVersion: randomUUID() };
    const region = randomUUID(), branch = randomUUID();
    if (!shared) {
      await sql("INSERT INTO app.org_unit(tenant_id,id,kind,name) VALUES($1,$1,'tenant','FL-2 fictional root') ON CONFLICT DO NOTHING", [tenant]);
      await put("org_unit", { id: region, kind: "region", parent_id: tenant, parent_kind: "tenant", name: "FL-2 fictional region" });
      await put("org_unit", { id: branch, kind: "branch", parent_id: region, parent_kind: "region", name: "FL-2 fictional branch" });
      await put("client_organisation", { id: client, branch_id: branch, name: "FL-2 fictional client", client_type: "housing_association" });
      await put("client_contract", { id: contract, client_id: client });
      // Same documents as packages/db/test/contractor.integration.test.ts; use the shared rules.
      const rules = referenceApprovalRulesV1;
      const contractDocument = clientContractDocumentV1.parse({ version: "client-contract.v1", reference: "FICTIONAL",
        startsOn: "2026-10-01", endsOn: null, sorVersionIds: [], tenderedAdjustment: { numerator: "-35", denominator: "1000" },
        photoRule: "required", vatCode: "synthetic-unreviewed", exportedNotBilledAlertDays: 30 });
      await put("approval_rule_version", { id: rule, client_id: client, contract_id: contract, revision: 1, document: rules });
      await put("client_contract_version", { id: contractVersion, client_id: client, contract_id: contract, revision: 1,
        rule_version_id: rule, document: contractDocument });
    }
    const scope = randomUUID(), extra = randomUUID(), revision = randomUUID(), binding = randomUUID(), request = randomUUID();
    const raise = await command("RecordOfficeExtra", `extra-origin:${jobId}:${extra}`);
    await put("scope_identity", { id: scope, job_id: jobId });
    await put("variation", { id: extra, job_id: jobId, scope_item_id: scope, capture_kind: "text", capture_text: "Fictional FL-2 extra",
      description: "Fictional FL-2 extra", job_track: "contractor", origin: "office_entry" });
    await put("extra_origin", { job_id: jobId, variation_id: extra, job_track: "contractor", kind: "office_entry", command_id: raise,
      raising_membership_id: actor, raising_role: "owner", provenance: "command", source_capture_kind: "text", source_capture_hash: h });
    await put("extra_event", { id: randomUUID(), job_id: jobId, variation_id: extra, sequence: 1, kind: "logged",
      command_id: raise, actor_membership_id: actor, server_recorded_at: now });
    await put("variation_revision", { id: revision, job_id: jobId, variation_id: extra, scope_item_id: scope, revision: 1,
      description: "Fictional FL-2 extra", quantity_decimal: "1", unit: "item", unit_rate_pence: "100", signed_delta_pence: "100",
      content_hash: h, confirmed_by_membership_id: actor, rate_provenance_kind: "human_entered", rate_source_ref: "FL-2 fixture",
      rate_source_hash: h, rate_version: "fixture.v1" });
    await put("extra_approval_revision_binding", { id: binding, job_id: jobId, variation_id: extra, logical_revision: 1,
      source_kind: "ordinary", source_revision_id: revision, variation_revision_id: revision, source_hash: h,
      command_id: raise, actor_membership_id: actor, binding_hash: h });
    const submit = await command("SubmitExtra");
    // Snapshot the actual requirement, as extra-approval-rules.integration.test.ts does.
    const { rows: [{ requirement, rule_hash: ruleHash }] } = await sql(
      "SELECT app.xa_requirement(document,100) AS requirement, encode(sha256(convert_to(document::text,'UTF8')),'hex') AS rule_hash FROM app.approval_rule_version WHERE tenant_id=$1 AND id=$2",
      [tenant, rule]);
    await put("extra_approval_request", { id: request, job_id: jobId, variation_id: extra, request_revision: 1, binding_id: binding,
      rule_version_id: rule, contract_version_id: contractVersion, client_id: client, rule_document_hash: ruleHash,
      requirement, comparisons: requirement.comparisons,
      net_pence: "100", revision_hash: h, command_id: submit, submitter_membership_id: actor, request_hash: h });
    await put("extra_approval_step_fact", { id: randomUUID(), job_id: jobId, variation_id: extra, request_id: request, step_index: 0,
      step_role: "supervisor", actor_kind: "member", actor_membership_id: actor, approved_hash: h, approved_net_pence: "100", command_id: submit });
    await put("extra_approval_outcome", { id: randomUUID(), job_id: jobId, variation_id: extra, request_id: request, kind: "approved",
      actor_kind: "member", actor_membership_id: actor, command_id: submit });
    await put("extra_escalation_fact", { id: randomUUID(), job_id: jobId, variation_id: extra, request_id: request,
      step_index: 0, eligible_roles: ["supervisor"] });

    // Inert approved artifact fixture: no executor is called, and the outbox is cancelled at insertion.
    const decision = randomUUID(), resolution = randomUUID(), authorization = randomUUID(), outbox = randomUUID();
    const expires = new Date(Date.now() + 3600000).toISOString(), content = "FL-2 fictional artifact", contentHash = hash(content);
    await put("decision", { id: decision, subject_type: "job", subject_ref: jobId, action_type: "extra.client_invite" });
    await put("decision_resolution", { id: resolution, decision_id: decision, resolution: "approved", actor_membership_id: actor });
    await put("action_authorization", { id: authorization, decision_id: decision, resolution_id: resolution,
      actor_membership_id: actor, action_type: "extra.client_invite", recipient: "fixture@jobguard-v2.invalid", content_hash: contentHash,
      aggregate_revision: 0, policy_version: "fixture.v1", expires_at: expires });
    await put("action_outbox", { id: outbox, authorization_id: authorization, adapter: "fake_email", provider_effect_key: outbox,
      action_type: "extra.client_invite", recipient: "fixture@jobguard-v2.invalid", content_hash: contentHash, immutable_content: content,
      aggregate_revision: 0, policy_version: "fixture.v1", authorization_expires_at: expires, status: "cancelled" });
    const link = randomUUID();
    await put("extra_client_link", { id: link, job_id: jobId, variation_id: extra, request_id: request, client_id: client,
      approver_membership_id: actor, recipient: "fixture@jobguard-v2.invalid", token_hash: hash(link), expires_at: expires,
      issued_by_membership_id: actor, authorization_id: authorization, outbox_action_id: outbox, command_id: submit });
    await put("extra_client_link_closure", { id: randomUUID(), link_id: link, kind: "revoked", actor_membership_id: actor, command_id: submit });

    // Use the same renderer/status shape as contractor-billing-fixtures.ts and the repository.
    const exported = renderBillingExport({ version: "billing-export.v1", clientContractId: contract, lines: [{
      jobId, extraId: extra, scopeItemId: scope, revisionId: revision, revisionHash: h, approvalBindingId: binding,
      approvalSnapshotHash: h, description: "Fictional FL-2 extra", quantity: "1", unit: "item",
      priceProvenance: "human_confirmed", approvedNet: { pence: 100, currency: "GBP" },
    }] });
    const batch = randomUUID(), line = exported.lines[0].exportLineId, imported = randomUUID(), fact = randomUUID(), run = randomUUID();
    const cmd = await command("FL2BillingFixture");
    await put("billing_export_batch", { id: batch, job_id: jobId, client_contract_id: contract, command_id: cmd,
      artifact: JSON.parse(exported.json), json_content: exported.json, csv_content: exported.csv,
      json_hash: exported.jsonHash, csv_hash: exported.csvHash, total_net_pence: "100" });
    await put("billing_export_line", { id: line, job_id: jobId, client_contract_id: contract, batch_id: batch,
      extra_id: extra, scope_item_id: scope, revision_id: revision, revision_hash: h, approval_request_id: request,
      approval_binding_id: binding, approved_net_pence: "100", line: exported.lines[0] });
    await put("billing_export_delivery", { id: randomUUID(), job_id: jobId, client_contract_id: contract, batch_id: batch,
      outbox_action_id: outbox, command_id: cmd });
    const exportLine = { exportLineId: line, jobId, extraId: extra, scopeItemId: scope, revisionId: revision, revisionHash: h };
    const done = { jobId, link, contract, actor, exportLine, shared: { client, contract, rule, contractVersion } };
    if (!billed) {
      await sql("UPDATE app.command_receipt SET status='succeeded',result='{}',completed_at=clock_timestamp() WHERE tenant_id=$1 AND command_id=ANY($2::uuid[])",
        [tenant, [raise, submit, cmd]]);
      return done;
    }
    await put("billing_status_import", { id: imported, job_id: jobId, command_id: cmd, transport: "csv", source_hash: h, actor_membership_id: actor });
    const amounts = { netPence: 100, vatPence: 20, grossPence: 120 };
    const status = normalizeBillingStatus({ version: "billing-status.v1", clientContractId: contract, source: "fictional",
      sourceEventId: fact, invoiceNumber: "FL-2", factType: "invoiced", effectiveAt: now, remittanceReference: null,
      reconciliationId: null, originalEventId: null, amount: amounts, explicit: null, separateInvoice: false, lineAdjustments: [],
      composition: { declared: amounts, lines: [{ externalInvoiceLineId: "FL-2", kind: "extra", existedAt: now, ...amounts,
        match: { exportLineId: line, jobId, extraId: extra, scopeItemId: scope, revisionId: revision, revisionHash: h } }] },
    });
    await put("billing_fact", { id: fact, job_id: jobId, client_contract_id: contract, import_id: imported, source: status.event.source,
      source_event_id: fact, invoice_number: "FL-2", payload: status.event, payload_hash: status.hash, match_valid: true });
    await put("billing_line_match", { id: randomUUID(), job_id: jobId, client_contract_id: contract, fact_id: fact,
      external_invoice_line_id: "FL-2", export_line_id: line, line_job_id: jobId });
    await put("billing_quarantine", { id: randomUUID(), job_id: jobId, client_contract_id: contract, fact_id: fact, reason: "fixture" });
    await put("billing_allocation_run", { id: run, job_id: jobId, client_contract_id: contract, source: status.event.source, invoice_number: "FL-2",
      input_hash: h, projection: deriveUnambiguousBilling([status.event]), command_id: cmd });
    await put("billing_application_event", { id: randomUUID(), job_id: jobId, run_id: run, command_id: cmd });
    // Fixture receipts are terminal before commit; none can be mistaken for pending product work.
    await sql("UPDATE app.command_receipt SET status='succeeded',result='{}',completed_at=clock_timestamp() WHERE tenant_id=$1 AND command_id=ANY($2::uuid[])",
      [tenant, [raise, submit, cmd]]);
    return done;
  });
}

const inserter = (sql, tenant) => async (table, values) => {
  const entries = Object.entries({ tenant_id: tenant, ...values });
  await sql(`INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`,
    entries.map(([, value]) => value));
};

// fixture (desktop P2 on 539c9ffd): the money rows sit on their own accepted job with a legacy v1 activation, so no
// v3 activation (which has no cap) ever reports the fixture's cap. A v1 switch-live can't run on V2, so the seed
// admin writes the activation and job columns exactly as 0012's switch_job_live does. Only the deferred mon3
// trial-admission check is skipped, by session_replication_role for this one transaction, as the Q89 fixture does.
async function v1Activation({ admin, withTenant, assert }, context, jobId) {
  return withTenant(admin, context, async db => {
    const sql = (text, values) => db.$client.query(text, values);
    const { rows: [accepted] } = await sql(`SELECT d.id AS document, d.document_version AS version, d.content_hash AS hash,
      q.net_value_pence AS net, app.current_actor() AS actor FROM app.job j
      JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
      JOIN app.quote_version q ON (q.tenant_id,q.job_id,q.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
      WHERE j.tenant_id=$1 AND j.id=$2 AND j.status='accepted'
        AND NOT EXISTS (SELECT FROM app.job_activation a WHERE (a.tenant_id,a.job_id)=(j.tenant_id,j.id))`, [context.tenantId, jobId]);
    assert.ok(accepted, "the v1 fixture binds to firm A's own accepted, never activated, job");
    await sql("SET LOCAL session_replication_role = replica");
    await sql(`INSERT INTO app.job_activation(id,tenant_id,job_id,accepted_document_id,accepted_document_version,accepted_document_hash,
      mode,activation_terms_version,fee_policy_version,actor_membership_id,activated_at)
      VALUES($1,$2,$3,$4,$5,$6,'pilot_no_charge','pilot_no_charge.v1','reference_fee_policy_v1',$7,clock_timestamp())`,
    [randomUUID(), context.tenantId, jobId, accepted.document, accepted.version, accepted.hash, accepted.actor]);
    await sql(`UPDATE app.job SET status='live',revision=revision+1,baseline_quote_version_id=$3,accepted_net_value_pence=$4,
      fee_policy_version='reference_fee_policy_v1',recovery_cap_pence=app.reference_recovery_cap($4),updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND id=$2`, [context.tenantId, jobId, accepted.document, accepted.net]);
  });
}

// fixture: the final-account and fee-illustration commands are fenced on V2. Their practice bridges accept only the
// jobguard_synthetic_demo database (REQUEST_BINDING_REFUSED and MODE_FORBIDDEN here), and a V2 no_charge
// switch-live writes job_activation_terms, never cap_snapshot. Only the seed admin connection writes these
// synthetic rows, bound to firm A's v1 fixture activation, accepted quote and scope. Every read proof uses runtime.
async function moneyFixture({ admin, withTenant, assert }, context, jobId) {
  return withTenant(admin, context, async db => {
    const sql = (text, values) => db.$client.query(text, values);
    const { rows: [base] } = await sql(`SELECT a.id AS activation, a.fee_policy_version AS policy, q.id AS quote, q.net_value_pence AS net,
      (SELECT s.id FROM app.scope_identity s WHERE (s.tenant_id,s.job_id)=(j.tenant_id,j.id) ORDER BY s.id LIMIT 1) AS scope
      FROM app.job j JOIN app.job_activation a ON (a.tenant_id,a.job_id)=(j.tenant_id,j.id)
      JOIN app.quote_version q ON (q.tenant_id,q.job_id,q.id)=(j.tenant_id,j.id,j.baseline_quote_version_id)
      WHERE j.tenant_id=$1 AND j.id=$2`, [context.tenantId, jobId]);
    assert.ok(base?.scope, "money fixture binds to firm A's v1 activation, accepted quote and scope");
    assert.equal(base.policy, "reference_fee_policy_v1", "a cap belongs only on a v1 activation");
    const tenant = context.tenantId, draft = randomUUID(), revision = randomUUID(), h = hash(`FL-2:${jobId}`);
    await sql(`INSERT INTO app.cap_snapshot(id,tenant_id,job_id,activation_id,baseline_quote_version_id,accepted_net_value_pence,
      currency,recovery_cap_pence,fee_policy_version,illustrative) VALUES($1,$2,$3,$4,$5,$6,'GBP',app.reference_recovery_cap($6),$7,true)`,
    [randomUUID(), tenant, jobId, base.activation, base.quote, base.net, base.policy]);
    await sql("INSERT INTO app.final_account_draft(id,tenant_id,job_id) VALUES($1,$2,$3)", [draft, tenant, jobId]);
    await sql(`INSERT INTO app.final_account_revision(id,tenant_id,job_id,final_account_draft_id,revision,source_hash,baseline_quote_version_id,
      currency,tax_policy_version,net_pence,tax_pence,total_pence,issue_blocked,findings)
      VALUES($1,$2,$3,$4,1,$5,$6,'GBP','candidate_m1_standard_v1',100,20,120,false,'[]')`, [revision, tenant, jobId, draft, h, base.quote]);
    await sql(`INSERT INTO app.final_account_line(id,tenant_id,job_id,final_account_revision_id,line_kind,source_id,scope_item_id,
      commercial_revision_id,description,net_pence,ordinal) VALUES($1,$2,$3,$4,'baseline',$5,$6,$7,'Fictional FL-2 final line',100,1)`,
    [randomUUID(), tenant, jobId, revision, randomUUID(), base.scope, randomUUID()]);
    await sql("UPDATE app.final_account_draft SET current_revision_id=$1,revision=1 WHERE tenant_id=$2 AND id=$3", [revision, tenant, draft]);
    // The CHECK constraints pin the retained recovery-18800.v1 illustration values.
    await sql(`INSERT INTO app.fee_illustration_source(tenant_id,job_id,command_id,source_version,accepted_net_pence,eligible_net_pence,
      gross_landed_pence,base_obligation_pence,base_settled_pence,prior_posting_pence,statement_issued_count,ledger_entry_count,source_ids)
      VALUES($1,$2,$3,'recovery-18800.v1',1880000,282000,338400,7900,0,20300,1,1,$4::uuid[])`,
    [tenant, jobId, randomUUID(), [randomUUID(), randomUUID()]]);
  });
}

// fixture (desktop P1 on 539c9ffd): firm A's imported job, in main's import shape as the Q89 fixture writes it
// (provenance 'imported', no session digest, a job_import_v3 row naming firm A's source job). 2106 makes it firm A's.
async function importFixture({ admin }, context, jobId, sourceJob, digest) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`UPDATE app.job SET provenance='imported', practice_session_digest=NULL, practice_scenario=NULL
      WHERE tenant_id=$1 AND id=$2`, [context.tenantId, jobId]);
    await client.query(`INSERT INTO app.job_import_v3 (tenant_id, id, job_id, source_job_id, session_digest, command_id,
      public_request_hash, fixture_id, snapshot, result, meter_exclusion_id, meter_reason, adopted_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'fictional-extension-v3','{"lifecyclePoint":"live"}',$8,$9,'ordinary_start_rule',now())`,
    [context.tenantId, randomUUID(), jobId, sourceJob, digest, randomUUID(), "a".repeat(64), { jobId, sourceJobId: sourceJob }, randomUUID()]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// fixture (desktop P1 on 539c9ffd): an invoice anchored on one job with lines for others under the anchor's client
// contract, stored as cb_ingest/cb_derive store a mixed-job invoice (fenced on V2): the fact's composition names
// every line's job, each match keeps its actual line_job_id, and the allocation run projects every line's amounts.
// matches: false stores the invoice with its composition only (as a quarantined import keeps it), so the composition
// half of v2_billing_invoice_visible is proved without any billing_line_match row.
async function mixedInvoice({ admin, withTenant }, context, anchor, lineFixtures, invoice, { matches = true } = {}) {
  return withTenant(admin, context, async db => {
    const sql = (text, values) => db.$client.query(text, values);
    const put = inserter(sql, context.tenantId);
    const now = new Date().toISOString(), h = hash(`${invoice}:${anchor.jobId}`);
    const fact = randomUUID(), imported = randomUUID(), run = randomUUID(), command = randomUUID();
    await put("command_receipt", { command_id: command, command_type: "FL2MixedInvoiceFixture", semantic_key: randomUUID(),
      request_hash: h, status: "processing", actor_membership_id: anchor.actor });
    await put("billing_status_import", { id: imported, job_id: anchor.jobId, command_id: command, transport: "csv", source_hash: h,
      actor_membership_id: anchor.actor });
    const line = { netPence: 100, vatPence: 20, grossPence: 120 };
    const n = lineFixtures.length, total = { netPence: 100 * n, vatPence: 20 * n, grossPence: 120 * n };
    const lines = lineFixtures.map((fixture, i) => ({ externalInvoiceLineId: `${invoice}-${i + 1}`, kind: "extra", existedAt: now, ...line,
      match: fixture.exportLine }));
    const status = normalizeBillingStatus({ version: "billing-status.v1", clientContractId: anchor.contract, source: "fictional",
      sourceEventId: fact, invoiceNumber: invoice, factType: "invoiced", effectiveAt: now, remittanceReference: null,
      reconciliationId: null, originalEventId: null, amount: total, explicit: null, separateInvoice: false, lineAdjustments: [],
      composition: { declared: total, lines } });
    await put("billing_fact", { id: fact, job_id: anchor.jobId, client_contract_id: anchor.contract, import_id: imported,
      source: status.event.source, source_event_id: fact, invoice_number: invoice, payload: status.event, payload_hash: status.hash, match_valid: true });
    for (const each of matches ? lines : []) {
      await put("billing_line_match", { id: randomUUID(), job_id: anchor.jobId, client_contract_id: anchor.contract, fact_id: fact,
        external_invoice_line_id: each.externalInvoiceLineId, export_line_id: each.match.exportLineId, line_job_id: each.match.jobId });
    }
    await put("billing_quarantine", { id: randomUUID(), job_id: anchor.jobId, client_contract_id: anchor.contract, fact_id: fact, reason: "fixture" });
    await put("billing_allocation_run", { id: run, job_id: anchor.jobId, client_contract_id: anchor.contract, source: status.event.source,
      invoice_number: invoice, input_hash: h, projection: deriveUnambiguousBilling([status.event]), command_id: command });
    await put("billing_application_event", { id: randomUUID(), job_id: anchor.jobId, run_id: run, command_id: command });
    await sql("UPDATE app.command_receipt SET status='succeeded',result='{}',completed_at=clock_timestamp() WHERE tenant_id=$1 AND command_id=$2",
      [context.tenantId, command]);
    return { fact, run };
  });
}

// The extra tables every contractor fixture populates, beside the nine billing tables.
const populatedExtras = ["extra_origin", "extra_event", "extra_approval_revision_binding", "extra_approval_request",
  "extra_approval_step_fact", "extra_approval_outcome", "extra_escalation_fact", "extra_client_link"];

// One seed-admin transaction; in replica mode (triggers off) by default, for main-only fixture rows and their exact cleanup.
async function adminTransaction(admin, work, { replica = true } = {}) {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    if (replica) await client.query("SET LOCAL session_replication_role = replica");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function register(helpers) {
  const { test, assert, admin, runtime, withTenant, contexts } = helpers;
  const count = async (scope, sql, values) => Number((scope
    ? await withTenant(runtime, scope, db => db.$client.query(sql, values))
    : await admin.query(sql, values)).rows[0].n);
  let prepared;
  const prepare = () => prepared ??= (async () => {
    const context = await contexts();
    // Each firm's contractor fixture copies that firm's own saved parties; firm B's accepted job gives it a set.
    await helpers.acceptedJob("second-builder");
    const fixtures = [], digests = [];
    for (const firm of [context.firmA, context.firmB]) {
      const { rows: [row] } = await withTenant(runtime, firm, db => db.$client.query("SELECT app.current_firm_profile_key() AS key"));
      assert.match(row.key, /^practice:[a-f0-9]{64}$/u);
      digests.push(row.key.slice("practice:".length));
      fixtures.push(await contractorFixture(helpers, firm, digests.at(-1)));
    }
    // Two more firm A contractor graphs, outside the per-firm fixture list: one imported (P1, 2106) and one that
    // anchors the mixed-job invoices.
    const imported = await contractorFixture(helpers, context.firmA, digests[0]);
    await importFixture(helpers, context.firmA, imported.jobId, fixtures[0].jobId, digests[0]);
    // Each invoice: firm A's anchor job's own exported line plus one other job's exported line, all under the anchor's
    // contract. Cross-firm: the other job is firm B's. Same firm: it is firm A's imported job.
    const crossAnchor = await contractorFixture(helpers, context.firmA, digests[0], { billed: false });
    const crossLine = await contractorFixture(helpers, context.firmB, digests[1], { billed: false, shared: crossAnchor.shared });
    const sameAnchor = await contractorFixture(helpers, context.firmA, digests[0], { billed: false });
    const sameLine = await contractorFixture(helpers, context.firmA, digests[0], { billed: false, shared: sameAnchor.shared });
    await importFixture(helpers, context.firmA, sameLine.jobId, sameAnchor.jobId, digests[0]);
    const cross = await mixedInvoice(helpers, context.firmA, crossAnchor, [crossAnchor, crossLine], "FL-2-CROSS");
    // Pre-review P2: the same cross-firm invoice with no match rows, under another invoice number.
    const unmatched = await mixedInvoice(helpers, context.firmA, crossAnchor, [crossAnchor, crossLine], "FL-2-CROSS-UNMATCHED",
      { matches: false });
    const same = await mixedInvoice(helpers, context.firmA, sameAnchor, [sameAnchor, sameLine], "FL-2-SAME");
    // H1 FL-01 (2325): the unmatched cross-firm invoice again, with firm B's job id stored in capitals. The billing
    // core writes ids in lower case, so the stored payload is changed by the seed admin with triggers off.
    const upper = await mixedInvoice(helpers, context.firmA, crossAnchor, [crossAnchor, crossLine], "FL-2-CROSS-UPPER",
      { matches: false });
    await adminTransaction(admin, async client => {
      const { rowCount } = await client.query(`UPDATE app.billing_fact SET payload=jsonb_set(payload,'{composition,lines}',
        (SELECT jsonb_agg(CASE WHEN l->'match'->>'jobId'=$3 THEN jsonb_set(l,'{match,jobId}',to_jsonb(upper($3))) ELSE l END ORDER BY o)
          FROM jsonb_array_elements(payload->'composition'->'lines') WITH ORDINALITY e(l,o)))
        WHERE tenant_id=$1 AND id=$2 AND payload->'composition'->'lines' @> jsonb_build_array(jsonb_build_object('match',jsonb_build_object('jobId',$3::text)))`,
      [context.firmA.tenantId, upper.fact, crossLine.jobId]);
      assert.equal(rowCount, 1, "the capitalised fixture names firm B's job");
    });

    const { rows: [own] } = await withTenant(runtime, context.firmA, db => db.$client.query(
      "SELECT j.id, app.current_actor() AS actor FROM app.job j JOIN app.job_activation_terms t ON (t.tenant_id,t.job_id)=(j.tenant_id,j.id) WHERE j.status='live' AND NOT EXISTS (SELECT FROM app.final_account_draft d WHERE (d.tenant_id,d.job_id)=(j.tenant_id,j.id)) AND NOT EXISTS (SELECT FROM app.fee_illustration_source f WHERE (f.tenant_id,f.job_id)=(j.tenant_id,j.id)) ORDER BY j.id LIMIT 1"));
    assert.ok(own, "positive control: seeded firm A has a live job with V2 activation terms");
    // The existing application commands are fenced on V2; prove the refusal before using the fixture.
    await assert.rejects(new FinalAccountCommandService(runtime).assemble(context.firmA, { version: "final-account.assemble.v1",
      commandId: randomUUID(), actorMembershipId: own.actor, jobId: own.id, expectedRevision: 0 }),
    error => error.code === "42501" && error.message === "REQUEST_BINDING_REFUSED");
    await assert.rejects(new FeeIllustrationRepository(runtime).create(context.firmA, own.id, randomUUID()),
      error => error.code === "42501" && error.message === "MODE_FORBIDDEN");
    const moneyJob = await helpers.acceptedJob();
    await v1Activation(helpers, context.firmA, moneyJob);
    await moneyFixture(helpers, context.firmA, moneyJob);
    return { context, fixtures, imported: imported.jobId, cross, unmatched, same, upper, v3Job: own.id, moneyJob };
  })();

  test("FL-2: populated positive controls for every family, both practice firms use runtime", async () => {
    const { context, fixtures, moneyJob } = await prepare();
    assert.equal(context.firmA.tenantId, context.firmB.tenantId);
    for (const [index, firm] of [context.firmA, context.firmB].entries()) {
      for (const table of [...families.billing.map(([table]) => table.slice("app.".length)), ...populatedExtras]) {
        const { rows } = await withTenant(runtime, firm, db => db.$client.query(`SELECT job_id FROM app.${table} WHERE job_id=ANY($1::uuid[])`,
          [fixtures.map(f => f.jobId)]));
        assert.deepEqual(rows, [{ job_id: fixtures[index].jobId }], `${table}: own row visible and other firm's row absent`);
      }
      const { rows } = await withTenant(runtime, firm, db => db.$client.query(
        "SELECT link_id FROM app.extra_client_link_closure WHERE link_id=ANY($1::uuid[])", [fixtures.map(f => f.link)]));
      assert.deepEqual(rows, [{ link_id: fixtures[index].link }], "indirect lock follows the visible parent");
    }
    for (const table of ["final_account_draft", "final_account_revision", "final_account_line", "cap_snapshot", "fee_illustration_source"]) {
      const sql = `SELECT count(*)::int AS n FROM app.${table} WHERE job_id=$1`;
      assert.ok(await count(context.firmA, sql, [moneyJob]) > 0, `${table}: a real positive control, never an empty-table pass`);
      assert.equal(await count(context.firmB, sql, [moneyJob]), 0, `${table}: firm B sees none of firm A's rows`);
    }
  });
  registerFirmChecks({ ...helpers, contexts: async () => (await prepare()).context }, "FL-2", families);

  // FL-02 (pre-pilot hardening; #1308 pre-review P2 4): no V2 flow writes these eleven tables, so the family checks
  // above can only say "policy present, no row proof" for them. fixture: the seed admin writes one firm A row in each,
  // on firm A's own contractor and money jobs, in replica mode (their commands and parent graphs are main-only and
  // fenced on V2), proves the lock on the populated rows through runtime, then takes exactly those rows out again.
  test("FL-2: the eleven money tables no V2 flow writes refuse firm B with a populated firm A row", async () => {
    const { context, fixtures, moneyJob } = await prepare();
    const tenant = context.firmA.tenantId, extraJob = fixtures[0].jobId, actor = fixtures[0].actor;
    const extra = fixtures[0].exportLine.extraId, scope = fixtures[0].exportLine.scopeItemId, h = hash(`FL-02:${moneyJob}`);
    const { rows: [money] } = await admin.query(`SELECT r.id AS revision, r.baseline_quote_version_id AS quote, l.id AS line,
      l.scope_item_id AS scope FROM app.final_account_revision r JOIN app.final_account_line l
      ON (l.tenant_id,l.job_id,l.final_account_revision_id)=(r.tenant_id,r.job_id,r.id) WHERE r.tenant_id=$1 AND r.job_id=$2`,
    [tenant, moneyJob]);
    assert.ok(money, "positive control: firm A's money fixture has a final-account revision and line");
    const id = () => randomUUID(), lock = id(), check = id(), invoice = id(), at = "2026-01-01T00:00:00Z";
    const rows = {
      closeout_answer: { id: id(), job_id: extraJob, work_order_id: id(), site_visit_id: id(), membership_id: actor,
        question_version: "closeout-question.v1", answer: "yes", command_id: id(), server_recorded_at: at },
      extra_duplicate_link: { id: id(), job_id: extraJob, duplicate_id: id(), canonical_id: extra, kind: "link", command_id: id(),
        actor_membership_id: actor, server_recorded_at: at },
      extra_order_line_link: { id: id(), job_id: extraJob, variation_id: extra, work_order_id: id(), revision_id: id(),
        scope_item_id: scope, command_id: id(), actor_membership_id: actor, server_recorded_at: at },
      extra_pack_artifact: { job_id: extraJob, variation_id: extra, pack_id: id(), actor_membership_id: actor, command_id: id(),
        content_version: "extra-source-pack.v1", manifest_digest: h, artifact: {}, source_references: JSON.stringify([]) },
      extra_pricing_basis: { id: id(), job_id: extraJob, variation_id: extra, revision: 1, pricing_basis: "unpriced",
        revision_content_hash: h, command_id: id(), actor_membership_id: actor, server_recorded_at: at },
      extra_sor_revision: { id: id(), job_id: extraJob, variation_id: extra, revision: 1, work_order_id: id(), work_order_revision_id: id(),
        sor_version_id: id(), sor_code: "FL-02", unit: "item", rate_pence: 100, adjustment_numerator: 0, adjustment_denominator: 1,
        coverage: "new", claimed_quantity: "1", quantity: "1", net_pence: 100, content_hash: h, request_hash: h, command_id: id(),
        raising_membership_id: actor, server_recorded_at: at },
      final_account_lock: { id: lock, job_id: moneyJob, final_account_revision_id: money.revision, baseline_quote_version_id: money.quote,
        capture_register_hash: h, line_set_hash: h, scope_disposition_hash: h, snapshot_digest: h, snapshot: {},
        declaration: "I've reviewed the work and extras on this job and this is my complete final account.",
        declaration_version: "final_account_declaration.v1", onboarding_terms_version: "synthetic_final_check_terms.v1",
        locking_membership_id: actor, locked_at: at, command_id: id(), audit_event_id: id() },
      final_account_lock_check: { id: check, job_id: moneyJob, lock_id: lock, evidence_cutoff_at: at, status: "pending" },
      final_account_invoice_binding: { job_id: moneyJob, invoice_id: invoice, invoice_kind: "final", lock_id: lock,
        revision_id: money.revision, check_id: check },
      final_account_invoiced_line: { job_id: moneyJob, invoice_id: invoice, final_account_line_id: money.line, revision_id: money.revision,
        scope_item_id: money.scope, commercial_revision_id: id(), line_kind: "baseline", source_id: id(), net_pence: 100, tax_pence: 20,
        gross_pence: 120 },
      final_account_scope_disposition: { id: id(), job_id: moneyJob, scope_item_id: money.scope, disposition: "done", actor_membership_id: actor,
        recorded_at: at, command_id: id(), audit_event_id: id() },
    };
    // Every family table that neither fixture above populates gets a row here, so none rests on the policy template alone.
    const fixtured = [...populatedExtras, "final_account_draft", "final_account_revision", "final_account_line"];
    const rest = [...families.extras, ...families["final account"]].map(([table]) => table.slice("app.".length))
      .filter(table => !fixtured.includes(table));
    assert.deepEqual(Object.keys(rows).sort(), rest.sort());
    const keyOf = (table, row) => row.id ? ["id", row.id] : table === "extra_pack_artifact" ? ["command_id", row.command_id]
      : table === "final_account_invoice_binding" ? ["invoice_id", row.invoice_id] : ["final_account_line_id", row.final_account_line_id];
    const values = row => Object.entries({ tenant_id: tenant, ...row });
    const insertSql = (table, entries) => `INSERT INTO app.${table} (${entries.map(([key]) => key).join(",")}) VALUES (${
      entries.map((_, i) => `$${i + 1}`).join(",")})`;
    const replica = work => adminTransaction(admin, work);
    await replica(async client => {
      for (const [table, row] of Object.entries(rows)) {
        const entries = values(row);
        await client.query(insertSql(table, entries), entries.map(([, value]) => value));
      }
    });
    try {
      for (const [table, row] of Object.entries(rows)) {
        const [key, value] = keyOf(table, row);
        const sql = `SELECT count(*)::int AS n FROM app.${table} WHERE tenant_id=$1 AND job_id=$2 AND ${key}=$3`;
        const args = [tenant, row.job_id, value];
        assert.equal(await count(null, sql, args), 1, `${table}: the fixture row is stored`);
        assert.equal(await count(context.firmA, sql, args), 1, `${table}: firm A reads its own populated row`);
        for (const [name, other] of [["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
          assert.equal(await count(other, `SELECT count(*)::int AS n FROM app.${table} WHERE job_id=$1`, [row.job_id]), 0,
            `${table}: ${name} reads a row of firm A's job`);
        }
      }
      // Writes. Runtime may INSERT into only two of the eleven and UPDATE or DELETE none; each firm policy is one
      // restrictive ALL policy with no separate WITH CHECK, so its USING expression also checks every written row.
      const tables = Object.keys(rows);
      const { rows: grants } = await admin.query(`SELECT c.relname AS table, p.privilege FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE']) p(privilege)
        WHERE n.nspname='app' AND c.relname=ANY($1) AND has_table_privilege('jobguard_runtime', c.oid, p.privilege)
        ORDER BY c.relname COLLATE "C", p.privilege`, [tables]);
      assert.deepEqual(grants, [{ table: "extra_duplicate_link", privilege: "INSERT" },
        { table: "extra_order_line_link", privilege: "INSERT" }], "runtime's only writes on the eleven are two INSERTs");
      const { rows: firmPolicies } = await admin.query(`SELECT c.relname AS table, p.polcmd, p.polpermissive,
        p.polwithcheck IS NULL AS no_check FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname=ANY($1) AND p.polname='v2_practice_firm'
        ORDER BY c.relname COLLATE "C"`, [tables]);
      assert.deepEqual(firmPolicies, tables.sort().map(table => ({ table, polcmd: "*", polpermissive: false, no_check: true })));
      // A copy of firm A's row (new id and command id) in each writable table, inserted as jobguard_runtime in a firm's
      // bound transaction. Their BEFORE INSERT guards (ent4b command receipts, lp8b actor) fire ahead of the policy check
      // and would refuse any direct write first, so the seed admin turns triggers off (replica) before SET ROLE: the
      // policy is then the only thing that can refuse. Firm A's insert succeeds (rolled back); firm B's is refused by
      // row-level security.
      const rolledBack = new Error("FL-02 rollback");
      // The order-line copy also gets a fresh variation and revision, since each is unique per tenant.
      const fresh = { extra_duplicate_link: {}, extra_order_line_link: { variation_id: randomUUID(), revision_id: randomUUID() } };
      const writeAs = (scope, table) => withTenant(admin, scope, async db => {
        const entries = values({ ...rows[table], id: randomUUID(), command_id: randomUUID(), ...fresh[table] });
        await db.$client.query("SET LOCAL session_replication_role = replica");
        await db.$client.query("SET LOCAL ROLE jobguard_runtime");
        await db.$client.query(insertSql(table, entries), entries.map(([, value]) => value));
        throw rolledBack;
      });
      for (const table of ["extra_duplicate_link", "extra_order_line_link"]) {
        await assert.rejects(writeAs(context.firmA, table), error => error === rolledBack, `${table}: firm A may write its own job`);
        for (const [name, other] of [["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
          await assert.rejects(writeAs(other, table), error => error.code === "42501" && /row-level security/u.test(error.message),
            `${table}: ${name}'s write onto firm A's job is refused by row-level security`);
        }
      }
    } finally {
      // Children first; exactly the fixture rows go, so no main-only row without its parents outlives the proof.
      await replica(async client => {
        for (const [table, row] of Object.entries(rows).reverse()) {
          const [key, value] = keyOf(table, row);
          const { rowCount } = await client.query(`DELETE FROM app.${table} WHERE tenant_id=$1 AND job_id=$2 AND ${key}=$3`,
            [tenant, row.job_id, value]);
          assert.equal(rowCount, 1, `${table}: exactly the fixture row is taken out`);
        }
      });
    }
  });

  // FL-03 (2263; #1308 pre-review "held for FL-3"): a receipt line allocation names its run's anchor job and the job
  // the line is for. fixture: no V2 flow writes allocation lines (cb_allocate is fenced on V2), so the seed admin writes
  // four on firm A's own runs: the same-firm invoice's run for its anchor job and for firm A's other job on that invoice,
  // the same run naming firm B's job (a line the invoice's composition never lists), and the cross-firm invoice's run.
  // Reads use runtime only.
  test("FL-2: a receipt line allocation is read only by a firm that sees its run and its own line's job (2263)", async () => {
    const { context, fixtures, cross, same } = await prepare();
    const tenant = context.firmA.tenantId;
    const runJob = async run => (await admin.query("SELECT job_id FROM app.billing_allocation_run WHERE tenant_id=$1 AND id=$2",
      [tenant, run])).rows[0].job_id;
    const sameJob = await runJob(same.run), crossJob = await runJob(cross.run), firmBJob = fixtures[1].jobId;
    // The same-firm invoice's other line is for firm A's imported job (sameLine), a different job from the run's anchor.
    const { rows: [{ line_job_id: otherJob }] } = await admin.query(`SELECT line_job_id FROM app.billing_line_match
      WHERE tenant_id=$1 AND fact_id=$2 AND line_job_id<>job_id`, [tenant, same.fact]);
    const line = (run, jobId, lineJob, ref) => ({ id: randomUUID(), job_id: jobId, run_id: run, source_ref: `FL-03:${ref}`,
      external_invoice_line_id: `FL-03-${ref}`, line_job_id: lineJob, rule: "pro_rata", gross_numerator: 120, gross_denominator: 1,
      net_numerator: 100, net_denominator: 1, matched_extra_numerator: 0, matched_extra_denominator: 1 });
    // source_ref order: a-own, b-other, c-foreign, d-cross.
    const own = line(same.run, sameJob, sameJob, "a-own"), other = line(same.run, sameJob, otherJob, "b-other"),
      foreign = line(same.run, sameJob, firmBJob, "c-foreign"), crossed = line(cross.run, crossJob, crossJob, "d-cross");
    const all = [own, other, foreign, crossed];
    // All four in one ordinary transaction (keys and triggers on), so a failed insert leaves none behind.
    await adminTransaction(admin, async client => {
      for (const row of all) {
        const entries = Object.entries({ tenant_id: tenant, ...row });
        await client.query(`INSERT INTO app.contractor_receipt_line_allocation (${entries.map(([key]) => key).join(",")})
          VALUES (${entries.map((_, i) => `$${i + 1}`).join(",")})`, entries.map(([, value]) => value));
      }
    }, { replica: false });
    const seen = async scope => (await withTenant(runtime, scope, db => db.$client.query(
      "SELECT id FROM app.contractor_receipt_line_allocation WHERE id=ANY($1::uuid[]) ORDER BY source_ref", [all.map(row => row.id)])))
      .rows.map(row => row.id);
    const migration = readFileSync(new URL("../migrations/2263_v2_receipt_line_allocation_firm_lock.sql", import.meta.url), "utf8");
    const policies = async () => (await admin.query(`SELECT polname,polcmd,polpermissive,polroles::text,
      pg_get_expr(polqual,polrelid) AS expression,pg_get_expr(polwithcheck,polrelid) AS check_expression FROM pg_policy
      WHERE polrelid='app.contractor_receipt_line_allocation'::regclass ORDER BY polname`)).rows;
    try {
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.contractor_receipt_line_allocation WHERE id=ANY($1::uuid[])",
        [all.map(row => row.id)])).rows[0].n, 4, "all four fixture lines are stored");
      assert.deepEqual(await seen(context.firmA), [own.id, other.id],
        "firm A reads the lines on its own run for its own jobs, the anchor and another same-firm job");
      for (const [name, firm] of [["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
        assert.deepEqual(await seen(firm), [], `${name} reads no line of firm A's runs, even one naming firm B's job`);
      }
      // Install over data: without 2263 the anchor's firm reads the line for firm B's job; the first install hides it.
      const installed = await policies();
      assert.deepEqual(installed.map(row => row.polname), ["tenant_isolation", "v2_practice_firm", "v2_practice_firm_invoice"]);
      try {
        await admin.query("DROP POLICY v2_practice_firm_invoice ON app.contractor_receipt_line_allocation");
        await admin.query("DROP POLICY v2_practice_firm ON app.contractor_receipt_line_allocation");
        assert.deepEqual((await seen(context.firmA)).sort(), all.map(row => row.id).sort(),
          "without 2263, the anchor's firm reads every line of its runs");
      } finally {
        await admin.query(migration);
      }
      assert.deepEqual(await policies(), installed, "the first install over data gives the bootstrap's exact policies");
      assert.deepEqual(await seen(context.firmA), [own.id, other.id]);
      for (let i = 0; i < 2; i++) {
        await admin.query(migration);
        assert.deepEqual(await policies(), installed);
      }
      // Runtime keeps SELECT only on this table.
      await assert.rejects(withTenant(runtime, context.firmA, db => db.$client.query(
        "UPDATE app.contractor_receipt_line_allocation SET rule=rule WHERE id=$1", [own.id])), error => error.code === "42501");
    } finally {
      // The immutable trigger refuses deletes, so the seed admin takes exactly the fixture lines out in replica mode.
      await adminTransaction(admin, async client => {
        const { rowCount } = await client.query("DELETE FROM app.contractor_receipt_line_allocation WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
          [tenant, all.map(row => row.id)]);
        assert.equal(rowCount, all.length);
      });
    }
  });

  test("FL-2: the cap fixture has its own v1 activation; the rehearsal's v3 job still reports no cap", async () => {
    const { context, v3Job, moneyJob } = await prepare();
    const activations = new PracticeActivationRepository(runtime);
    const v3 = await activations.view(context.firmA, v3Job);
    assert.ok(v3.terms, "positive control: the v3 job has V2 activation terms");
    assert.notEqual(v3.activation.policyVersion, "reference_fee_policy_v1");
    assert.equal(v3.activation.recoveryCapPence, null, "the v3 activation reports no cap");
    assert.equal(v3.effects.capSnapshots, 0);
    const { rows: [cap] } = await admin.query("SELECT recovery_cap_pence::int AS cap FROM app.cap_snapshot WHERE job_id=$1", [moneyJob]);
    const v1 = await activations.view(context.firmA, moneyJob);
    assert.equal(v1.activation.policyVersion, "reference_fee_policy_v1");
    assert.equal(v1.activation.recoveryCapPence, cap.cap, "only the v1 fixture activation reports the fixture cap");
  });

  test("FL-2: an imported job's money and billing rows are its importing firm's only (2106)", async () => {
    const { context, imported } = await prepare();
    for (const table of [...families.billing.map(([table]) => table.slice("app.".length)), ...populatedExtras]) {
      const sql = `SELECT count(*)::int AS n FROM app.${table} WHERE job_id=$1`;
      const rows = await count(null, sql, [imported]);
      assert.ok(rows > 0, `${table}: the imported job has a populated row`);
      assert.equal(await count(context.firmA, sql, [imported]), rows, `${table}: the importing firm reads every row`);
      for (const [name, other] of [["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
        assert.equal(await count(other, sql, [imported]), 0, `${table}: ${name} reads none of firm A's imported job`);
      }
    }
  });

  test("FL-2: a mixed-job invoice is visible only to a firm that sees every job it represents", async () => {
    const { context, cross, unmatched, same } = await prepare();
    const invoiceRows = async (scope, { fact, run }) => Object.fromEntries(await Promise.all([
      ["app.billing_fact", "id", fact], ["app.billing_line_match", "fact_id", fact], ["app.billing_quarantine", "fact_id", fact],
      ["app.billing_allocation_run", "id", run], ["app.billing_application_event", "run_id", run],
    ].map(async ([table, key, id]) => [table, await count(scope, `SELECT count(*)::int AS n FROM ${table} WHERE ${key}=$1`, [id])])));
    const whole = { "app.billing_fact": 1, "app.billing_line_match": 2, "app.billing_quarantine": 1,
      "app.billing_allocation_run": 1, "app.billing_application_event": 1 };
    const none = Object.fromEntries(Object.keys(whole).map(table => [table, 0]));
    assert.deepEqual(await invoiceRows(null, cross), whole, "the cross-firm invoice is stored whole");
    assert.deepEqual(await invoiceRows(null, same), whole, "the same-firm invoice is stored whole");
    // Anchored on firm A's job with a line on firm B's job: neither firm reads any of it.
    for (const [name, firm] of [["firm A", context.firmA], ["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
      assert.deepEqual(await invoiceRows(firm, cross), none, `${name} reads part of a cross-firm invoice`);
    }
    // With no match rows, the composition alone names firm B's job: still no firm reads any of it.
    assert.deepEqual(await invoiceRows(null, unmatched), { ...whole, "app.billing_line_match": 0 }, "the unmatched invoice is stored");
    for (const [name, firm] of [["firm A", context.firmA], ["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
      assert.deepEqual(await invoiceRows(firm, unmatched), none, `${name} reads part of an unmatched cross-firm invoice`);
    }
    // Two of firm A's jobs (its session job and its imported job): firm A reads all of it, firm B none.
    assert.deepEqual(await invoiceRows(context.firmA, same), whole, "firm A reads its own two-job invoice");
    for (const [name, firm] of [["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
      assert.deepEqual(await invoiceRows(firm, same), none, `${name} reads firm A's two-job invoice`);
    }
  });

  // H1 FL-01 (2325; #1308 desktop Codex LATER): the invoice helper asks app.job's own rule, app.v2_job_hidden (2106),
  // instead of a copy of its ownership CASE, so the two can't drift. A job id the rule matches in any letter case
  // hides the invoice too (2189's copy compared text, so a capitalised id named no job and the invoice showed).
  test("FL-2: a mixed-job invoice asks the job rule itself, whatever the id's letter case (2325)", async () => {
    const { context, upper } = await prepare();
    const helper = "app.v2_billing_invoice_visible(uuid,uuid,uuid,text,text)";
    const { rows: [row] } = await admin.query(`SELECT pg_get_userbyid(proowner) AS owner,prosecdef,proacl::text AS acl,prosrc
      FROM pg_proc WHERE oid=to_regprocedure($1)`, [helper]);
    assert.ok(row, "the invoice helper is installed");
    assert.match(row.prosrc, /app\.v2_job_hidden\(t, x\.job_id\)/u, "the helper asks the job rule");
    assert.doesNotMatch(row.prosrc, /practice_session_digest|v2_firm_owns_imported_job|current_firm_profile_key/u,
      "the helper keeps no copy of the job ownership rule");
    assert.equal(row.owner, "jobguard_migration");
    assert.equal(row.prosecdef, true);
    const { rows: [rule] } = await admin.query(
      "SELECT has_function_privilege('jobguard_runtime','app.v2_job_hidden(uuid,text)','EXECUTE') AS runtime, has_function_privilege('jobguard_migration','app.v2_job_hidden(uuid,text)','EXECUTE') AS owner");
    assert.deepEqual(rule, { runtime: false, owner: true }, "runtime still can't ask the job rule (2320); the helper's owner can");
    const rows = async scope => count(scope, "SELECT count(*)::int AS n FROM app.billing_fact WHERE id=$1", [upper.fact]);
    assert.equal(await rows(null), 1, "the capitalised invoice is stored");
    for (const [name, firm] of [["firm A", context.firmA], ["firm B", context.firmB], ["firm B's real company", context.firmBReal]]) {
      assert.equal(await rows(firm), 0, `${name} reads an invoice naming firm B's job in capitals`);
    }
    // Upgrade: a database at 2189's helper (re-running 2189 restores its body) shows firm A the capitalised invoice;
    // 2325 installed over that data hides it and gives the bootstrap's exact helper, and two more runs change nothing.
    const source = async () => (await admin.query(`SELECT pg_get_userbyid(proowner) AS owner,prosecdef,provolatile,proconfig,
      proacl::text,prosrc FROM pg_proc WHERE oid=to_regprocedure($1)`, [helper])).rows;
    const installed = await source();
    const m2325 = readFileSync(new URL("../migrations/2325_v2_billing_invoice_job_rule.sql", import.meta.url), "utf8");
    try {
      await admin.query(readFileSync(new URL("../migrations/2189_v2_firm_lock_money.sql", import.meta.url), "utf8"));
      assert.match((await source())[0].prosrc, /practice_session_digest/u, "2189 restores its own copy of the rule");
      assert.equal(await rows(context.firmA), 1, "before 2325, firm A reads the invoice naming firm B's job in capitals");
    } finally {
      await admin.query(m2325);
    }
    for (let i = 0; i < 3; i++) {
      if (i) await admin.query(m2325);
      assert.deepEqual(await source(), installed, "2325 over an upgraded database gives the bootstrap's helper");
      assert.equal(await rows(context.firmA), 0, "after 2325, firm A reads none of it");
    }
  });

  test("FL-2: firm B cannot insert, update or delete firm A's final-account draft", async () => {
    const { context, moneyJob } = await prepare();
    const read = () => admin.query("SELECT to_jsonb(d) AS row FROM app.final_account_draft d WHERE tenant_id=$1 AND job_id=$2",
      [context.firmA.tenantId, moneyJob]);
    const before = (await read()).rows;
    assert.equal(before.length, 1, "positive control: firm A's populated draft");
    await assert.rejects(withTenant(runtime, context.firmB, db => db.$client.query(
      "INSERT INTO app.final_account_draft(tenant_id,job_id,id) VALUES($1,$2,$3)",
      [context.firmA.tenantId, moneyJob, randomUUID()])),
    error => error.code === "42501" && /row-level security/u.test(error.message));
    for (const statement of [
      "UPDATE app.final_account_draft SET revision=revision+1 WHERE tenant_id=$1 AND job_id=$2",
      "DELETE FROM app.final_account_draft WHERE tenant_id=$1 AND job_id=$2",
    ]) {
      await assert.rejects(withTenant(runtime, context.firmB, db => db.$client.query(statement,
        [context.firmA.tenantId, moneyJob])), error => error.code === "42501");
    }
    assert.deepEqual((await read()).rows, before, "all refused writes leave the draft unchanged");
  });

  // Desktop P2 on 539c9ffd: bootstrap installs 2189 before any row exists, so reapplying alone never exercises a first
  // install over data. This removes exactly what 2189 adds, proves the populated tables are then open across firms,
  // installs 2189 once over them, and requires every row unchanged and locked; then reapplies twice.
  test("FL-2: migration 2189 installs over populated pre-2189 tables, keeps every row, and reapplies without change", async () => {
    const { context, fixtures, moneyJob } = await prepare();
    const tables = Object.values(families).flat().map(([table]) => table);
    const billingInvoice = ["app.billing_fact", "app.billing_allocation_run", "app.billing_line_match", "app.billing_quarantine",
      "app.billing_application_event"];
    const helper = "app.v2_billing_invoice_visible(uuid,uuid,uuid,text,text)";
    const catalog = async () => ({
      policies: (await admin.query(`SELECT c.oid::regclass::text AS table_name,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity,
        p.polname,p.polcmd,p.polpermissive,p.polroles::text,pg_get_expr(p.polqual,p.polrelid) AS expression,
        pg_get_expr(p.polwithcheck,p.polrelid) AS check_expression FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
        WHERE c.oid=ANY($1::regclass[]) ORDER BY 1,p.polname`, [tables])).rows,
      helper: (await admin.query(`SELECT pg_get_userbyid(proowner) AS owner,prosecdef,provolatile,proconfig,proacl::text,prosrc
        FROM pg_proc WHERE oid=to_regprocedure($1)`, [helper])).rows,
    });
    const rows = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, (await admin.query(
      `SELECT count(*)::int AS n,md5(coalesce(string_agg(t::text,'|' ORDER BY t::text),'')) AS digest FROM ${table} t`)).rows[0]])));
    const m2189 = readFileSync(new URL("../migrations/2189_v2_firm_lock_money.sql", import.meta.url), "utf8");
    // H1 FL-01: 2325 replaces 2189's invoice helper, and the bootstrap runs it after 2189 every time.
    const m2325 = readFileSync(new URL("../migrations/2325_v2_billing_invoice_job_rule.sql", import.meta.url), "utf8");
    // Two statements, as the bootstrap runs them: 2189 ends in SET LOCAL ROLE, which would last into 2325 in one string.
    const install = async () => { await admin.query(m2189); await admin.query(m2325); };
    const installed = await catalog(), stored = await rows();
    assert.equal(installed.policies.filter(row => row.polname === "v2_practice_firm").length, 34);
    assert.equal(installed.policies.filter(row => row.polname === "v2_practice_firm_invoice").length, 5);
    assert.equal(installed.helper.length, 1);
    // The tables firm A's own fixtures populate (another flow's rows, such as AUTH-1's lock, are not firm A's).
    const firmAJobs = [fixtures[0].jobId, moneyJob];
    const firmARows = (scope, table) => count(scope, `SELECT count(*)::int AS n FROM ${table} t WHERE ${table === "app.extra_client_link_closure"
      ? "link_id = ANY($2::uuid[]) AND $1::uuid[] IS NOT NULL" : "job_id = ANY($1::uuid[]) AND $2::uuid[] IS NOT NULL"}`,
    [firmAJobs, [fixtures[0].link]]);
    const populated = [];
    for (const table of tables) if (await firmARows(null, table) > 0) populated.push(table);
    assert.ok(populated.length >= 23, `populated pre-2189 tables: ${populated.join(", ")}`);
    const firmBReads = () => Promise.all(populated.map(async table => [table, await firmARows(context.firmB, table)]));
    try {
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        for (const table of tables) await client.query(`DROP POLICY v2_practice_firm ON ${table}`);
        for (const table of billingInvoice) await client.query(`DROP POLICY v2_practice_firm_invoice ON ${table}`);
        await client.query(`DROP FUNCTION ${helper}`);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      // Before 2189: firm B reads firm A's populated rows on every table, so the install below has real work to do.
      const open = (await firmBReads()).filter(([, n]) => n === 0).map(([table]) => table);
      assert.deepEqual(open, [], "without 2189, firm B reads firm A's rows on every populated table");
    } finally {
      await install();
    }
    assert.deepEqual(await rows(), stored, "the first install changes no stored row");
    assert.deepEqual(await catalog(), installed, "the first install over data gives the bootstrap's exact catalog");
    const closed = (await firmBReads()).filter(([, n]) => n > 0).map(([table]) => table);
    assert.deepEqual(closed, [], "after 2189, firm B reads none of firm A's rows");
    for (let i = 0; i < 2; i++) {
      await install();
      assert.deepEqual(await catalog(), installed);
      assert.deepEqual(await rows(), stored);
    }
  });
}
