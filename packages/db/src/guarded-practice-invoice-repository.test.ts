import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { FinalAccountLockError } from "@jobguard/core";
import { afterEach, expect, it, vi } from "vitest";
import { GuardedPracticeInvoiceRepository } from "./guarded-practice-invoice-repository.js";
import { verifiedTenantContextForQueuedJob } from "./tenant-context.js";

afterEach(() => { vi.unstubAllEnvs(); });

it.each(["JOB_WORK_CLOSED", "FINAL_ACCOUNT_LOCK_REQUIRED", "private SQL diagnostic"])("maps only known invoice refusals: %s", async message => {
 const error = new Error(message);
 const query = vi.fn(async (sql: string) => {
  if (sql.includes("app.issue_practice_customer_invoice")) throw error;
  return { rows: [], rowCount: 0 };
 });
 const release = vi.fn();
 const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
 const repo = new GuardedPracticeInvoiceRepository(pool);
 const result = repo.issue(verifiedTenantContextForQueuedJob(randomUUID()), {
  jobId: randomUUID(), finalAccountRevisionId: randomUUID(), actorMembershipId: randomUUID(),
  commandId: randomUUID(), recipient: "practice-customer@example.invalid", issuedOn: "2026-11-01",
 });
 if (message === "private SQL diagnostic") await expect(result).rejects.toBe(error);
 else await expect(result).rejects.toEqual(new FinalAccountLockError(message as "JOB_WORK_CLOSED" | "FINAL_ACCOUNT_LOCK_REQUIRED"));
 expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
 expect(release).toHaveBeenCalledOnce();
});

it("replaces only the latest invoice routine, guarding new commands after replay under the job lock", () => {
 const priorMigration = readFileSync(new URL("../migrations/0237_final_check_prerequisites.sql", import.meta.url), "utf8");
 const start = priorMigration.indexOf("CREATE OR REPLACE FUNCTION app.issue_practice_customer_invoice(");
 const prior = priorMigration.slice(start, priorMigration.indexOf("END $$;", start) + "END $$;".length);
 const migration = readFileSync(new URL("../migrations/0524_practice_invoice_closed_job.sql", import.meta.url), "utf8");
 const replacementStart = migration.indexOf("CREATE OR REPLACE FUNCTION");
 const replacement = migration.slice(replacementStart, migration.indexOf("END $$;", replacementStart) + "END $$;".length);
 const guard = " PERFORM app.ch4_require_open(p_tenant,p_job);\n";
 expect(replacement.replace(guard, "")).toBe(prior);
 expect(replacement.split(guard)).toHaveLength(2);
 const guardIndex = replacement.indexOf(guard);
 expect(replacement.indexOf("FOR UPDATE;")).toBeLessThan(guardIndex);
 expect(replacement.indexOf("prior->>'outboxStatus'; RETURN;")).toBeLessThan(guardIndex);
 expect(guardIndex).toBeLessThan(replacement.indexOf("IF p_recipient !~"));
});

it("outside review B2.1/B2.2: the guarded issue reply uses the same balance and recipient as every invoice read", async () => {
 // Codex BA18: the frozen copy's recipient is read only in the pilot, so this runs as the pilot.
 vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
 vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
 const invoiceId = randomUUID(), revisionId = randomUUID(), hash = "a".repeat(64);
 const selects: string[] = [];
 const query = vi.fn(async (sql: string) => {
  if (sql.includes("to_regclass")) return { rows: [{ present: true }], rowCount: 1 };
  if (sql.includes("app.issue_practice_customer_invoice")) return { rows: [{ invoice_id: invoiceId, pdf_sha256: hash, source_hash: hash }], rowCount: 1 };
  if (sql.includes("FROM app.customer_invoice i WHERE i.tenant_id=$1 AND i.id=$2")) {
   selects.push(sql);
   // A replay after a £1,000 stage deduction, a £50 credit and a £600 payment on a £2,750 invoice.
   return { rows: [{ id: invoiceId, invoice_number: "INV-7", issued_on: "2026-12-01", issued_date: "2026-12-01", pdf_sha256: hash,
    final_account_revision_id: revisionId, source_hash: hash, net_pence: "229167", tax_pence: "45833", total_pence: "275000",
    deducted_pence: "100000", credited_pence: "5000", paid_pence: "60000", pilot_recipient: "sam@example.com" }], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
 });
 const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
 const reply = await new GuardedPracticeInvoiceRepository(pool).issue(verifiedTenantContextForQueuedJob(randomUUID()), {
  jobId: randomUUID(), finalAccountRevisionId: revisionId, actorMembershipId: randomUUID(),
  commandId: randomUUID(), recipient: "practice-customer@example.invalid", issuedOn: "2026-12-01",
 });
 expect(reply).toMatchObject({ totalPence: 275000, deductedPence: 100000, creditedPence: 5000, paidPence: 60000,
  balancePence: 110000, customerCreditPence: 0, recipient: "sam@example.com" });
 expect(selects).toHaveLength(1);
 expect(selects[0]).toMatch(/credited_pence/u);
 expect(selects[0]).toMatch(/paid_pence/u);
 expect(selects[0]).toMatch(/v2_final_invoice_deduction/u);
 expect(selects[0]).toMatch(/nullif\(btrim\(d\.document->'billTo'->>'email'\),''\)/u);
});
