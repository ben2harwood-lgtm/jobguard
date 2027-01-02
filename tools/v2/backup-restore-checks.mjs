// H2 follow-ups (C4, #1407 desktop Codex P2s): the pure checks the backup-restore rehearsal uses, kept here so a plain
// unit test (tools/v2-backup-restore-checks.test.mjs) can prove them without a live stack.
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The bootstrap capture tools/v2/seed.mjs makes first (its captureId); a seeded V2 database always holds it. */
export const SEED_BOOTSTRAP_CAPTURE_ID = "e2020000-0000-4000-8000-000000000001";

/**
 * The foreign keys the seed suite's fixture surgery breaks on purpose (it writes in replica mode), by "table constraint".
 * Only these may be held out of the restore and put back NOT VALID; any other broken key is a stop-and-investigate,
 * even on the synthetic stack. Read from the v2/main push run of 19 Dec (CI 50549710031, "H2 held foreign key" lines).
 * A seed test that adds new surgery adds its key here, by name, in the same PR.
 */
export const SEED_FIXTURE_ORPHAN_KEYS = Object.freeze([
  "app.final_account_lock final_account_lock_tenant_id_audit_event_id_fkey",
  "app.final_account_lock final_account_lock_tenant_id_command_id_fkey",
  "app.final_account_lock final_account_lock_tenant_id_job_id_final_account_revision_fkey",
  "app.final_account_lock final_account_lock_tenant_id_locking_membership_id_fkey",
  "app.final_account_scope_disposition final_account_scope_disposition_tenant_id_command_id_fkey",
  "app.job_diary_entry job_diary_entry_tenant_id_command_id_fkey",
  "app.job_import_v3 job_import_v3_tenant_id_command_id_fkey",
  "app.job_party_binding job_party_binding_tenant_id_site_id_site_revision_id_fkey",
  "app.job_site_source_receipt job_site_source_receipt_tenant_id_job_id_variation_id_extr_fkey",
  "app.job_work_state_event job_work_state_event_tenant_id_audit_event_id_fkey",
  "app.job_work_state_event job_work_state_event_tenant_id_command_id_fkey",
  "app.purchase_order_draft purchase_order_draft_tenant_id_requirement_id_fkey",
  "app.purchase_order_draft purchase_order_requirement_job_fk",
  "app.quote_send quote_send_tenant_id_authorization_id_fkey",
  "app.quote_send quote_send_tenant_id_outbox_action_id_fkey",
  "app.supplier_bill_supersession supplier_bill_supersession_tenant_id_audit_event_id_fkey",
  // Q149B-PAYNOW (2361) seed test: a deduction stands in for a stage invoice it never makes (replica mode), on purpose.
  "app.v2_final_invoice_deduction v2_final_invoice_deduction_tenant_id_job_id_final_invoice__fkey",
  "app.v2_final_invoice_deduction v2_final_invoice_deduction_tenant_id_job_id_stage_invoice__fkey",
  "app.v2_saved_words_erasure v2_saved_words_erasure_tenant_id_source_id_fkey",
]);

/** Broken keys that are not named fixture orphans, as "table constraint (n rows)". Empty means every one is expected. */
export function unexpectedOrphanKeys(broken, allowed = SEED_FIXTURE_ORPHAN_KEYS) {
  const named = new Set(allowed);
  return broken.filter(key => !named.has(`${key.child} ${key.conname}`)).map(key => `${key.child} ${key.conname} (${key.rows} rows)`);
}

/** The major version a PostgreSQL client prints for --version ("pg_dump (PostgreSQL) 16.4 (Ubuntu ...)"), or null. */
export function postgresMajor(versionText) {
  const match = /\(PostgreSQL\)\s+(\d+)(?:\.\d+)?/u.exec(versionText);
  return match ? Number(match[1]) : null;
}

/**
 * The PostgreSQL 16 client tools. The embedded server is 16, and 17+ clients write SET transaction_timeout, which a 16
 * server refuses (packages/db/test/lp6a-practice-restore.integration.test.ts). Ubuntu keeps each major's tools in
 * /usr/lib/postgresql/<major>/bin, while the bare names on PATH go to the newest one installed, so prefer that directory.
 */
export const PG_TOOLS = ["pg_dump", "pg_dumpall", "pg_restore"];
export function pg16Tool(name, { exists = existsSync, directory = "/usr/lib/postgresql/16/bin" } = {}) {
  const pinned = join(directory, name);
  return exists(pinned) ? pinned : name;
}
