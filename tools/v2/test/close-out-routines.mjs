// Q74 V2-G6A: main's close-out routines that 2222 (Final Check and invoice) re-installs in the V2 database only.
// Each body is main's latest, read from main's own migration files, with only its database-name predicate widened
// to the V2 database and there only to the shared practice tenant. The parity tests and the migrations both lean
// on this list, so neither can drift from main without a test failing.
import { mainDefinition } from "./main-routines.mjs";

const practice = "'11111111-1111-4111-8111-111111111111'::uuid";
/** A V2 close-out transaction: the signed-in person's own linked credential, set only by V2's close-out commands,
 * is a live credential of this transaction's firm held by an owner (app.v2_close_out_owner, 2222). Main's commands
 * never set it. */
export const v2CloseOutOwner = "app.v2_close_out_owner()";
/**
 * "not the demo database" becomes "not the demo database, and not the V2 database for the practice tenant". A
 * session-path routine (`session`) also needs a V2 close-out transaction; the worker's routines have no session.
 */
const refuse = (tenant, { distinct = false, session = true } = {}) => {
  const not = distinct ? " IS DISTINCT FROM " : "<>";
  const credential = session ? ` OR NOT ${v2CloseOutOwner}` : "";
  return [`current_database()${not}'jobguard_synthetic_demo'`,
    `(current_database()${not}'jobguard_synthetic_demo' AND (current_database()${not}'jobguard_v2_local' OR ${tenant} IS DISTINCT FROM ${practice}${credential}))`];
};
/** "the demo database" (these two already require the practice tenant beside it) also allows a V2 close-out transaction. */
const allow = ["current_database()='jobguard_synthetic_demo'",
  `(current_database()='jobguard_synthetic_demo' OR (current_database()='jobguard_v2_local' AND ${v2CloseOutOwner}))`];

/** 2222: what the final account, its lock, Final Check and the final invoice reach. */
export const finalCheckRoutines = {
  "app.answer_job_proof_statement": refuse("t"),
  "app.company_final_check_authority": refuse("t", { distinct: true }),
  "app.lp11_bind_shadow_job": refuse("t", { session: false }),
  "app.lp11_lock_practice_approval": refuse("requested_tenant", { session: false }),
  "app.issue_practice_customer_invoice": allow,
  "app.issue_lock_bound_customer_invoice": allow,
};
/** 2222's one change to job_proof_authority: the session digest comes from V2's resolver, never from lp6. */
export const proofAuthority = { name: "app.job_proof_authority",
  pair: ["app.job_proof_session_digest()", "app.v2_job_proof_session_digest()"], count: 2 };

/** What the V2 body must be: main's latest body with only `pair` swapped, `count` times. */
export function expectedCloseOutBody(name, [from, to], count = 1) {
  const { body } = mainDefinition(name);
  if (body.split(from).length !== count + 1) throw new Error(`${name}: main's predicate must appear exactly ${count} time(s)`);
  return body.split(from).join(to);
}

/** The full CREATE OR REPLACE statement a migration carries: main's header and body, the body changed as above. */
export function closeOutStatement(name, pair, count = 1) {
  const { header, statement, body, file } = mainDefinition(name);
  const tail = statement.slice(header.length + body.length);
  return { file, sql: header.replace(/^CREATE (?:OR REPLACE )?FUNCTION/u, "CREATE OR REPLACE FUNCTION") +
    expectedCloseOutBody(name, pair, count) + tail };
}

/** Q150 (2308): the one other change the V2 final invoice routine carries. Main's two DEMO-CUST sequence lines become
 * the firm's own invoice number run; nothing else in the body differs from 2222's. */
export const invoiceNumberRun = { name: "app.issue_lock_bound_customer_invoice",
  from: "INSERT INTO app.customer_invoice_sequence(id,tenant_id,next_number) VALUES(gen_random_uuid(),p_tenant,2) ON CONFLICT(tenant_id) DO UPDATE SET next_number=app.customer_invoice_sequence.next_number+1 RETURNING next_number-1 INTO n;\n number:='DEMO-CUST-'||lpad(n::text,6,'0');",
  to: "PERFORM app.v2_vat_gate_hold(p_tenant,p_job,p_command); number:=app.v2_allocate_invoice_number(p_tenant,'final',invoice_id);" };

/** Q150 (2308): main's older practice invoice issue gets one added line on V2, a refusal straight after its tenant
 * check, so no V2 invoice skips the VAT gate or takes a DEMO-CUST number. */
export const practiceInvoiceRefusal = { name: "app.issue_practice_customer_invoice",
  anchor: "THEN RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE='42501'; END IF;",
  line: "\n IF current_database()='jobguard_v2_local' THEN RAISE EXCEPTION 'V2_INVOICE_GATE_REQUIRED' USING ERRCODE='42501'; END IF;" };

/** Q149 (2322): the final invoice records its stage invoice deductions in its own transaction, one added line just
 * before its result. */
export const finalDeductions = { name: "app.issue_lock_bound_customer_invoice",
  anchor: " result:=jsonb_build_object('invoiceId',invoice_id,'invoiceNumber',number,",
  line: " PERFORM app.v2_record_final_deductions(p_tenant,p_job,invoice_id,p_kind);\n" };

/** Q149B (2323): the final invoice's paper prints each issued stage invoice and the amount now due, one added line
 * straight after its full Total. */
export const finalDeductionsPdf = { name: "app.issue_lock_bound_customer_invoice",
  anchor: "'Total GBP: '||to_char(gross::numeric/100,'FM999999999990.00')||chr(10)||",
  line: "\n  app.v2_final_deduction_text(p_tenant,p_job,p_kind,net,tax)||" };

/** Q152 (2324): a no-VAT final invoice charges net only (one added line straight after main's total check, which still
 * compares the final account's full figures), and its paper prints no VAT line. */
export const noVatInvoice = { name: "app.issue_lock_bound_customer_invoice",
  anchor: " IF p_kind='final' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) THEN RAISE EXCEPTION 'FINAL_ACCOUNT_TOTAL_MISMATCH'; END IF;",
  line: "\n IF app.v2_invoice_no_vat(p_tenant,p_job,p_command) THEN tax:=0; gross:=net; END IF;",
  vatFrom: "'VAT GBP: '||to_char(tax::numeric/100,'FM999999999990.00')||chr(10)||",
  vatTo: "CASE WHEN tax=0 AND app.v2_invoice_no_vat(p_tenant,p_job,p_command) THEN '' ELSE 'VAT GBP: '||to_char(tax::numeric/100,'FM999999999990.00')||chr(10) END||" };

/** CW-11c (2360, Codex BA17): main's total check as 2360 leaves it, word for word. */
export const movedTotalCheck = " IF p_kind='final' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) AND NOT (tax=0 AND gross=net AND net=final_row.net_pence AND final_row.total_pence=final_row.net_pence+final_row.tax_pence AND app.v2_invoice_no_vat(p_tenant,p_job,p_command) AND NOT EXISTS (SELECT FROM app.quote_acceptance qa JOIN app.quote_document_version qd ON (qd.tenant_id,qd.job_id,qd.id)=(qa.tenant_id,qa.job_id,qa.document_id) WHERE (qa.tenant_id,qa.job_id)=(p_tenant,p_job) AND COALESCE((qd.snapshot->>'noVat')::boolean,false))) THEN RAISE EXCEPTION 'FINAL_ACCOUNT_TOTAL_MISMATCH'; END IF;";

/** SUPP-INV (2368): the firm's run numbers each invoice from the issue routine as its own kind, final or supplementary. */
export const supplementaryNumber = {
  from: "number:=app.v2_allocate_invoice_number(p_tenant,'final',invoice_id);",
  to: "number:=app.v2_allocate_invoice_number(p_tenant,p_kind,invoice_id);" };

/** What a V2 body must be once 2322, 2323, 2324, 2360 and 2368 have run: 2222's body, plus exactly one of the changes above. */
export function expectedV2Body(name, pair) {
  const body = expectedCloseOutBody(name, pair);
  if (name === invoiceNumberRun.name) {
    if (body.split(invoiceNumberRun.from).length !== 2) throw new Error(`${name}: main's sequence lines must appear exactly once`);
    const run = body.split(invoiceNumberRun.from).join(invoiceNumberRun.to);
    const { anchor, line } = finalDeductions;
    if (run.split(anchor).length !== 2) throw new Error(`${name}: the result line must appear exactly once`);
    const recorded = run.split(anchor).join(line + anchor);
    const pdf = finalDeductionsPdf;
    if (recorded.split(pdf.anchor).length !== 2) throw new Error(`${name}: the Total line must appear exactly once`);
    const printed = recorded.split(pdf.anchor).join(pdf.anchor + pdf.line);
    const vat = noVatInvoice;
    if (printed.split(vat.anchor).length !== 2) throw new Error(`${name}: main's total check must appear exactly once`);
    if (printed.split(vat.vatFrom).length !== 2) throw new Error(`${name}: the VAT line must appear exactly once`);
    const q152 = printed.split(vat.anchor).join(vat.anchor + vat.line).split(vat.vatFrom).join(vat.vatTo);
    // CW-11c (2360): the no-VAT line moves to just before main's total check (a no-VAT final account has tax 0), and
    // the check also accepts a no-VAT final invoice of a pre-CW-11c account priced with VAT (Codex BA17, 29 Dec).
    const cw11c = q152.split(vat.anchor + vat.line).join(vat.line.slice(1) + "\n" + movedTotalCheck);
    // SUPP-INV (2368): the run numbers an invoice as its own kind, so an invoice for extra work is 'supplementary'.
    if (cw11c.split(supplementaryNumber.from).length !== 2) throw new Error(`${name}: 2308's number line must appear exactly once`);
    return cw11c.split(supplementaryNumber.from).join(supplementaryNumber.to);
  }
  if (name === practiceInvoiceRefusal.name) {
    const { anchor, line } = practiceInvoiceRefusal;
    if (body.split(anchor).length !== 2) throw new Error(`${name}: main's tenant check must appear exactly once`);
    return body.split(anchor).join(anchor + line);
  }
  return body;
}
