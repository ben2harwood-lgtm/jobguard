import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { pilotInvoiceDocumentV1, renderPilotInvoicePdf } from "@jobguard/core";
import { PracticeInvoiceRepository, creditFigures } from "./practice-invoice-repository.js";
import { verifiedTenantContextFromMembership, type AuthenticatedMembership } from "./tenant-context.js";

vi.mock("./audit.js", () => ({ appendAuditBatch: vi.fn(async () => []) }));
const tenantId = randomUUID(), jobId = randomUUID(), invoiceId = randomUUID();
const context = verifiedTenantContextFromMembership({ tenantId, identityUserId: randomUUID(), membershipId: randomUUID() } as AuthenticatedMembership);
const invoice = {
  id: invoiceId, invoice_number: "DEMO-CUST-000001", issued_on: "2026-10-14",
  pdf_sha256: "a".repeat(64), source_hash: "b".repeat(64), final_account_revision_id: randomUUID(),
  net_pence: "20003", tax_pence: "4001", total_pence: "24004", credited_pence: "0", paid_pence: "0",
};
const credit = {
  id: randomUUID(), credit_number: "DEMO-CN-000001", net_pence: "-10001", tax_pence: "-2000",
  total_pence: "-12001", reason: "Synthetic correction", pdf_sha256: "c".repeat(64),
  source_invoice_hash: invoice.pdf_sha256, approved_at: "2026-10-14T10:00:00Z",
};
function scriptedPool(answer: (sql: string) => unknown[]) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    const rows = answer(sql);
    return { rows, rowCount: rows.length };
  });
  const release = vi.fn();
  const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
  return { repo: new PracticeInvoiceRepository(pool), query, release };
}
const creditInput = (netPence = 1) => ({ jobId, invoiceId, netPence, reason: "Synthetic correction" });
const issueInput = { jobId, finalAccountRevisionId: randomUUID(), actorMembershipId: randomUUID(),
  commandId: randomUUID(), recipient: "practice-customer@example.invalid", issuedOn: "2026-10-14" };

describe("practice invoice audit regressions (scripted SQL responses)", () => {
  it("credit history and balance share one snapshot", async () => {
    let committed = false;
    const { repo } = scriptedPool(sql => {
      if (sql.startsWith("SELECT i.*")) {
        // A second connection commits immediately after this statement's snapshot.
        const row = { ...invoice, credits: committed ? [credit] : [] };
        committed = true;
        return [row];
      }
      if (sql.startsWith("SELECT * FROM app.customer_credit_note")) return committed ? [credit] : [];
      return [];
    });
    const view = await repo.creditView(context, jobId, invoiceId);
    expect(view.invoice.balancePence).toBe(view.invoice.totalPence + view.credits.reduce((n, c) => n + c.totalPence, 0));
  });

  it("split credits cannot exceed original net principal", async () => {
    const { repo, query } = scriptedPool(sql => {
      if (sql.includes("app.issue_practice_customer_credit_note")) return [{ credit_note_id: credit.id, credit_number: credit.credit_number, pdf_sha256: credit.pdf_sha256, total_pence: "-1" }];
      if (sql.includes("FROM app.customer_invoice i")) return [{ ...invoice, credited: "24003", credited_net: "20003" }];
      return [];
    });
    await expect(repo.previewCredit(context, creditInput())).rejects.toThrow("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
    await expect(repo.issueCredit(context, { ...creditInput(), actorMembershipId: randomUUID(), commandId: randomUUID(), previewHash: "d".repeat(64) })).rejects.toThrow("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
    expect(query.mock.calls.some(([sql]) => sql.includes("app.issue_practice_customer_credit_note"))).toBe(false);
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements.filter(sql => sql.includes("pg_advisory_xact_lock"))).toHaveLength(2);
    for (const index of statements.flatMap((sql, i) => sql.includes("FROM app.customer_invoice i") ? [i] : [])) {
      expect(statements.slice(0, index).some(sql => sql.includes("pg_advisory_xact_lock"))).toBe(true);
    }
  });

  it("revised account cannot rebill previously invoiced scope", async () => {
    const { repo, query } = scriptedPool(sql => {
      if (sql.includes("AS rebill_blocked")) return [{ rebill_blocked: true }];
      if (sql.includes("app.issue_practice_customer_invoice")) return [{ invoice_id: invoiceId, pdf_sha256: invoice.pdf_sha256, source_hash: invoice.source_hash }];
      if (sql.includes("FROM app.customer_invoice")) return [invoice];
      return [];
    });
    await expect(repo.issue(context, issueInput)).rejects.toThrow("INVOICE_CORRECTION_OR_SUPPLEMENTARY_REQUIRED");
    expect(query.mock.calls.some(([sql]) => sql.includes("app.issue_practice_customer_invoice"))).toBe(false);
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  });

  it("completed credit commands still replay after all original net has been credited", async () => {
    const { repo, query } = scriptedPool(sql => {
      if (sql.includes("FROM app.command_receipt")) return [{ found: 1 }];
      if (sql.includes("app.issue_practice_customer_credit_note")) return [{ credit_note_id: credit.id, credit_number: credit.credit_number, pdf_sha256: credit.pdf_sha256, total_pence: "-12001" }];
      if (sql.includes("FROM app.customer_invoice i")) return [{ ...invoice, credited: "24003", credited_net: "20003" }];
      if (sql.includes("FROM app.audit_event")) return [{ found: 1 }];
      return [];
    });
    expect(await repo.issueCredit(context, { ...creditInput(10001), actorMembershipId: randomUUID(), commandId: randomUUID(), previewHash: "d".repeat(64) })).toMatchObject({ creditNoteId: credit.id, totalPence: -12001 });
    expect(query.mock.calls.some(([sql]) => sql.includes("app.issue_practice_customer_credit_note"))).toBe(true);
  });
});

it("batch invoice projection uses one owned snapshot, explicit empty groups and the existing mapper", async () => {
  const empty = randomUUID(), digest = "d".repeat(64);
  const { repo, query } = scriptedPool(sql => sql.includes("group_job_id") ? [
    { ...invoice, group_job_id: jobId, paid_pence: "2000", credited_pence: "1000" },
    { id: null, group_job_id: empty },
  ] : sql.startsWith("SELECT i.*") ? [{ ...invoice, paid_pence: "2000", credited_pence: "1000" }] : []);
  const batch = await repo.listForJobs(context, [jobId, empty], digest);
  // Q149B: each group also carries its stage invoices; a database with no stage invoice table has none.
  expect(batch).toEqual([{ jobId, invoices: await repo.list(context, jobId), stageInvoices: [] }, { jobId: empty, invoices: [], stageInvoices: [] }]);
  const statements = query.mock.calls.filter(([sql]) => sql.includes("group_job_id"));
  expect(statements).toHaveLength(1);
  expect(statements[0]?.[1]).toEqual([tenantId, digest, [jobId, empty]]);
  expect(statements[0]?.[0]).toContain("practice_owned_job");
  expect(statements[0]?.[0]).toContain("app.sandbox_run");
  expect(statements[0]?.[0]).toContain("app.customer_payment_reversal");
});
it("Q149B: each job's stage invoices carry their unreversed receipts, balance and credit, by job", async () => {
  const stage = randomUUID(), other = randomUUID(), credited = randomUUID();
  const { repo, query } = scriptedPool(sql => sql.includes("group_job_id") ? [{ id: null, group_job_id: jobId }]
    : sql.includes("to_regclass('app.v2_stage_invoice')") || sql.includes("to_regclass('app.v2_stage_credit_note')") ? [{ present: true }]
    : sql.includes("FROM app.v2_stage_invoice s") ? [
      { job_id: jobId, id: stage, invoice_number: "INV-7", total_pence: "13680", paid_pence: "6840", credited_pence: "0" },
      { job_id: jobId, id: other, invoice_number: "INV-8", total_pence: "18240", paid_pence: "18340", credited_pence: "0" },
      // CREDIT-NOTE B (2373): a credit note takes its total off what the invoice charges; paid beyond that is credit.
      { job_id: jobId, id: credited, invoice_number: "INV-9", total_pence: "12000", paid_pence: "12000", credited_pence: "2400" }] : []);
  expect(await repo.listForJobs(context, [jobId], "d".repeat(64))).toEqual([{ jobId, invoices: [], stageInvoices: [
    { id: stage, number: "INV-7", totalPence: 13680, paidPence: 6840, creditedPence: 0, balancePence: 6840, customerCreditPence: 0 },
    { id: other, number: "INV-8", totalPence: 18240, paidPence: 18340, creditedPence: 0, balancePence: 0, customerCreditPence: 100 },
    { id: credited, number: "INV-9", totalPence: 12000, paidPence: 12000, creditedPence: 2400, balancePence: 0, customerCreditPence: 2400 }] }]);
  const read = query.mock.calls.find(([sql]) => sql.includes("FROM app.v2_stage_invoice s"));
  expect(read?.[0]).toContain("app.v2_stage_invoice_payment_reversal");
  expect(read?.[0]).toContain("FROM app.v2_stage_credit_note c");
  expect(read?.[1]).toEqual([tenantId, [jobId]]);
});
it("CREDIT-NOTE B: before 2373 a stage invoice has no credit notes; credited past its total is refused", async () => {
  const stage = randomUUID();
  const rows = (credited: string) => scriptedPool(sql => sql.includes("group_job_id") ? [{ id: null, group_job_id: jobId }]
    : sql.includes("to_regclass('app.v2_stage_invoice')") ? [{ present: true }]
    : sql.includes("to_regclass('app.v2_stage_credit_note')") ? [{ present: false }]
    : sql.includes("FROM app.v2_stage_invoice s") ? [{ job_id: jobId, id: stage, invoice_number: "INV-7", total_pence: "13680",
      paid_pence: "0", credited_pence: credited }] : []);
  const before = rows("0");
  expect((await before.repo.listForJobs(context, [jobId], "d".repeat(64)))[0]!.stageInvoices[0]!.creditedPence).toBe(0);
  expect(before.query.mock.calls.find(([sql]) => sql.includes("FROM app.v2_stage_invoice s"))?.[0]).not.toContain("v2_stage_credit_note");
  await expect(rows("13681").repo.listForJobs(context, [jobId], "d".repeat(64))).rejects.toThrow("INVOICE_AMOUNT_INVALID");
});
it("batch refuses missing owned groups and never reads all invoices for an empty list or invalid digest", async () => {
  const { repo, query } = scriptedPool(() => []);
  expect(await repo.listForJobs(context, [], "d".repeat(64))).toEqual([]);
  expect(query).not.toHaveBeenCalled();
  await expect(repo.listForJobs(context, [jobId], "")).rejects.toThrow("UNAUTHENTICATED");
  expect(query).not.toHaveBeenCalled();
  await expect(repo.listForJobs(context, [jobId], "d".repeat(64))).rejects.toThrow("NOT_FOUND");
});
it("guarded batch retains the practice material digest binding", async () => {
  const { GuardedPracticeInvoiceRepository } = await import("./guarded-practice-invoice-repository.js");
  const { createHash } = await import("node:crypto");
  const session = randomUUID(), digest = createHash("sha256").update(session).digest("hex");
  const { repo, query } = scriptedPool(sql => sql.includes("group_job_id") ? [{ id: null, group_job_id: jobId }] : []);
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  try {
    const guarded = new GuardedPracticeInvoiceRepository(repo.pool, session);
    expect(await guarded.listForJobs(context, [jobId], digest)).toEqual([{ jobId, invoices: [], stageInvoices: [] }]);
    expect(query.mock.calls).toContainEqual(["SELECT set_config('app.practice_material_digest', $1, true)", [digest]]);
  } finally { vi.unstubAllEnvs(); }
});

// Outside review R2 (A8.37): a V2 final invoice's credits are worked out on what it charged after its stage deductions,
// the same way main's credit routine does once 2372 has run. Each case below was a penny out before.
describe("CREDIT-NOTE A: credit VAT on what a final invoice charged after its deductions", () => {
 const final = (net: number, tax: number, dNet = 0, dTax = 0, credits: [number, number][] = []) => ({
  net_pence: net, tax_pence: tax, total_pence: net + tax, deducted_net: dNet, deducted_tax: dTax,
  credited_net: credits.reduce((s, [n]) => s + n, 0), credited_tax: credits.reduce((s, [, t]) => s + t, 0),
  credited: credits.reduce((s, [n, t]) => s + n + t, 0) });
 it("the exact remaining net takes exactly the VAT left (£100.06 + £20.01 less £50.03 + £10.01: £50.03 + £10.00)", () => {
  expect(creditFigures(final(10006, 2001, 5003, 1001), 5003)).toEqual({ tax: 1000, gross: 6003, available: 6003 });
 });
 it("the other rounding direction leaves no VAT penny behind (£100.04 + £20.01 less £50.02 + £10.00: £50.02 + £10.01)", () => {
  expect(creditFigures(final(10004, 2001, 5002, 1000), 5002)).toEqual({ tax: 1001, gross: 6003, available: 6003 });
 });
 // Codex BA24: £400.08 + £80.02 less three stages of £100.02 + £20.00: the full £100.02 left takes the £20.02 VAT left,
 // two pence over a fresh 20%, and its paper is a valid credit note that prints.
 it("a full credit after three rounded stage deductions takes all the VAT left, and its credit note parses and renders", () => {
  const { tax, gross } = creditFigures(final(40008, 8002, 30006, 6000), 10002);
  expect([tax, gross]).toEqual([2002, 12004]);
  const supplier = { name: "Harbour Joinery Ltd", addressLines: ["4 Quay Street", "Bristol"] };
  const billTo = { name: "Sam Patel", email: "sam@example.test", address: { addressLines: ["7 Elm Road"], postcode: "BS6 2BB" } };
  const document = { version: "pilot-invoice.v1", kind: "credit", number: "INV-5", issuedOn: "2027-03-05", supplyDate: "2027-03-05",
   supplier, vatNumber: "GB123456789", billTo, site: { addressLines: ["7 Elm Road"], postcode: "BS6 2BB" },
   lines: [{ description: "Credit for INV-4", netPence: 10002 }], netPence: 10002, taxPence: tax, totalPence: gross, billed: [],
   due: { netPence: 10002, taxPence: tax, totalPence: gross }, corrects: { number: "INV-4", issuedOn: "2027-03-01", reason: "Work not done" } };
  expect(() => renderPilotInvoicePdf(pilotInvoiceDocumentV1.parse(document))).not.toThrow();
 });
 it("credits in parts add up to exactly what was charged, never more", () => {
  let row = final(10006, 2001, 5003, 1001);
  const parts: [number, number][] = [];
  for (const net of [1, 1999, 3003]) {
   const { tax } = creditFigures(row, net);
   parts.push([net, tax]);
   row = final(10006, 2001, 5003, 1001, parts);
  }
  expect(parts.reduce((s, [n, t]) => s + n + t, 0)).toBe(6003);
  expect(() => creditFigures(row, 1)).toThrow("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
 });
 it("one penny over what was charged is refused", () => {
  expect(() => creditFigures(final(10006, 2001, 5003, 1001), 5004)).toThrow("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
 });
 it("an invoice with no deductions keeps main's own rule on its own figures", () => {
  expect(creditFigures(final(10006, 2001), 10006)).toEqual({ tax: 2001, gross: 12007, available: 12007 });
  expect(creditFigures(final(10006, 2001), 5003)).toEqual({ tax: 1001, gross: 6004, available: 12007 });
 });
});
