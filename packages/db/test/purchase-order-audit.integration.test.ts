import { closeWorkerFixtureDatabase } from "./worker-login-fixture.js";
import { outboundWorkerPool } from "../src/worker-pool.js";
import { WorkerActionExecutor } from "../src/worker-action-executor.js";
import { assertV3AuditChain } from "./lp4-writer-catchup-fixture.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authenticatePracticeSession, DEMO_TENANT_ID, DEMO_MEMBERSHIP_ID, DEMO_IDENTITY_USER_ID,
  issuePracticeSession, migrate, practiceMaterialPool } from "../src/index.js";
import { MaterialApplication } from "../../../apps/api/src/material.application.js";
import { MerchantOrderApplication } from "../../../apps/api/src/merchant-order.application.js";
import { PurchaseOrderApplication } from "../../../apps/api/src/purchase-order.application.js";
import { PurchaseOrderActionRepository } from "../src/purchase-order-action-repository.js";
import { FakeMerchantOrderPort } from "../src/purchase-order-action.js";
import { ActionExecutor, operateOutbox } from "../src/outbox.js";
import { bindIssuedCredential, withTenant } from "../src/tenant-context.js";
import { verifiedTenantContextFromMembership, type AuthenticatedMembership } from "../src/tenant-context.js";
import { rolledBack } from "./upgrade-proof-utils.js";
import { testTenantContext, testBoundTenantContext } from "./tenant-context-test-utils.js";
import { meterCompany } from "./meter-persistence-fixtures.js";
import type { WorkFixture } from "./job-work-state-fixtures.js";
import { MaterialRepository } from "../src/material-repository.js";
import { PurchaseOrderRepository } from "../src/purchase-order-repository.js";
import { closeTestPools, freePort } from "./pool-test-utils.js";

let postgres: EmbeddedPostgres, admin: Pool, runtime: Pool, directory: string;
let upgradeRevisionId: string;
beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  directory = await mkdtemp(join(tmpdir(), "jobguard-po-audit-"));
  const port = await freePort(58000, 300);
  postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password: "synthetic",
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  await postgres.initialise(); await postgres.start(); await postgres.createDatabase("jobguard_synthetic_demo");
  const connection = { host: "127.0.0.1", port, database: "jobguard_synthetic_demo" };
  admin = new Pool({ ...connection, user: "postgres", password: "synthetic" });
  // Install current main first, retain a real synthetic PO, then apply this branch's
  // migration through the normal runner. Fresh install is covered by tenancy's runner.
  await migrate({ query: async (sql: string, values?: unknown[]) => {
    // V2-E3: defer 2014 to the upgrade pass, keeping the predecessor fixture intact.
    if (sql.startsWith("SELECT 1 FROM public.jobguard_schema_migration")
      && String(values?.[0]).endsWith("_v2_stock.sql")) return { rows: [{}], rowCount: 1 };
    if (sql.startsWith("SELECT 1 FROM public.jobguard_schema_migration")
      && [
        // V2-D4B: dedicated V2 bootstrap only, deferred in the upgrade fixture.
        "_v2_crew_brief_translation.sql",
        "_dark_merchant_order.sql", "_order_attestation_session.sql", "_manual_attestation_synthetic_gate.sql",
        "_lp11_bound_tenant_rls.sql", "_lp12_narrow_owners.sql", "_v2_work_plan.sql", "_v2_work_plan_edits.sql",
        "_v2_plan_disposition.sql", "_v2_plan_variation_scope.sql", "_v2_measurement.sql",
        // V2-K8: local-only table, provisioned by the V2 bootstrap.
        "_v2_hire.sql",
        // V2-B1A walk session record
        "_v2_walk_record.sql",
        // V2-C3C
        "_v2_crew_contact.sql", "_v2_crew_brief.sql",
        "_v2_materials_enquiry.sql",
        // V2-K2A: local-only table, provisioned by the V2 bootstrap.
        "_v2_calendar_feed.sql",
        // V2-E1 open facts.
        "_v2_open_fact.sql",
        // V2-K3 Friday update, provisioned by the V2 bootstrap.
        "_v2_friday_update.sql",
        // V2-E8 crew day lists, provisioned by the V2 bootstrap.
        "_v2_crew_day_list.sql",
        // V2-F1 trade progress, provisioned by the V2 bootstrap.
        "_v2_task_progress.sql",
        // V2-E2 fact replies.
        "_v2_fact_reply.sql",
        // V2-E7 fact reminders.
        "_v2_fact_reminder.sql",
        // V2-DV1 diary notes the customer can see, provisioned by the V2 bootstrap.
        "_v2_diary_share.sql",
        // V2-G1 snag list and register, provisioned by the V2 bootstrap.
        "_v2_snag_list.sql", "_v2_snag_register.sql",
        // V2-DF-7 spoken-quote questions, provisioned by the V2 bootstrap after E1.
        "_v2_open_fact_spoken_quote.sql",
        // V2-E6 apply and tell, provisioned by the V2 bootstrap.
        "_v2_swap_tell.sql",
        // V2-DF-12 keeping and deleting job data, provisioned by the V2 bootstrap.
        "_v2_data_keeping.sql",
        // V2-DF-3 crew availability, provisioned by the V2 bootstrap.
        "_v2_crew_availability.sql",
        // V2-G2 handover versions and V2-G3 release.
        "_v2_handover_version.sql", "_v2_handover_release.sql",
        // H1 MM-03 audit firm resolver read policies, provisioned by the V2 bootstrap.
        "_v2_handover_release_stop.sql", "_v2_review_request.sql", "_v2_aftercare_offer.sql",
        "_v2_audit_firm_resolver_read.sql"].some(stem => String(values?.[0]).endsWith(stem))) return { rows: [{}], rowCount: 1 };
    // V2-K5A: absent from the shared synthetic upgrade fixture; applied on the second pass.
    if (sql.startsWith("SELECT 1 FROM public.jobguard_schema_migration") &&
      (String(values?.[0]).endsWith("_v2_payment_schedule.sql") || String(values?.[0]).endsWith("_v2_payment_stage_due.sql") ||
        String(values?.[0]).endsWith("_v2_stage_invoice_draft.sql"))) return { rows: [{}], rowCount: 1 };
    // Q06 V2-K9: V2-only migration is exercised by the dedicated seed suite.
    if (sql.startsWith("SELECT 1 FROM public.jobguard_schema_migration")
      && String(values?.[0]).endsWith("_v2_rams_draft.sql")) return { rows: [{}], rowCount: 1 };
    return admin.query(sql, values);
  } } as Pick<Pool, "query">);
  await admin.query("INSERT INTO control_plane.tenant(id) VALUES($1)", [DEMO_TENANT_ID]);
  await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [DEMO_IDENTITY_USER_ID]);
  const account = randomUUID();
  await admin.query("INSERT INTO app.account(tenant_id,id,name) VALUES($1,$2,'Fictional order account')", [DEMO_TENANT_ID, account]);
  await admin.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')",
    [DEMO_TENANT_ID, DEMO_MEMBERSHIP_ID, account, DEMO_IDENTITY_USER_ID]);
  // Login setup only: no additional runtime privileges or grants.
  await admin.query("ALTER ROLE jobguard_runtime LOGIN PASSWORD 'synthetic'");
  runtime = new Pool({ ...connection, user: "jobguard_runtime", password: "synthetic", max: 5 });
  const legacy = await fixture();
  upgradeRevisionId = (await legacy.orders.revise(legacy.job, legacy.input)).id;
  // V2-E3: the V2-only migration must also be harmless on the ordinary database.
  await migrate(admin);
  expect((await admin.query("SELECT to_regprocedure('app.v2_work_plan_edit_scope_check()') AS scope_check")).rows[0].scope_check).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_stock_delivery') AS stock")).rows[0].stock).toBeNull();
  // V2-G1: the snag list and register stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.snag') AS snag, to_regclass('app.v2_snag_owner') AS owner")).rows[0]).toEqual({ snag: null, owner: null });
  // V2-G2 and V2-G3: handover versions and releases stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_handover_version') AS version, to_regclass('app.v2_handover_release') AS release")).rows[0]).toEqual({ version: null, release: null });
  expect((await admin.query("SELECT to_regclass('app.v2_measurement') AS measurement")).rows[0].measurement).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_crew_brief') AS brief")).rows[0].brief).toBeNull();
  // V2-D4B must not provision tables in the shared synthetic database.
  expect((await admin.query("SELECT to_regclass('app.v2_crew_brief_translation') AS translation")).rows[0].translation).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_material_line') AS line, to_regclass('app.v2_material_enquiry') AS enquiry, to_regclass('app.v2_material_enquiry_command') AS command")).rows[0]).toEqual({ line: null, enquiry: null, command: null });
  expect((await admin.query("SELECT to_regclass('app.v2_open_fact') AS fact, to_regclass('app.v2_open_fact_change') AS change")).rows[0]).toEqual({ fact: null, change: null });
  expect((await admin.query("SELECT to_regclass('app.v2_crew_day_list') AS list")).rows[0].list).toBeNull();
  // Q144 DF-13: the spoken-extra link stays absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_variation_capture') AS link")).rows[0].link).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_crew_availability') AS availability")).rows[0].availability).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_task_progress') AS progress")).rows[0].progress).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_fact_reply_request') AS request, to_regclass('app.v2_reply_recipient') AS recipient")).rows[0]).toEqual({ request: null, recipient: null });
  // V2 b1a walk session record
  expect((await admin.query("SELECT to_regclass('app.v2_walk_session') AS session, to_regclass('app.v2_walk_entry') AS entry")).rows[0]).toEqual({ session: null, entry: null });
  // V2-DV1: the diary share table stays absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_diary_share') AS share")).rows[0].share).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_fact_reminder') AS reminder, to_regclass('app.v2_fact_reminder_run') AS run")).rows[0]).toEqual({ reminder: null, run: null });
  // V2-DF-7: the set-aside table stays absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_spoken_question_dismissal') AS dismissal")).rows[0].dismissal).toBeNull();
  expect((await admin.query("SELECT to_regclass('app.v2_swap_tell') AS swap")).rows[0].swap).toBeNull();
  // V2-DF-12: the keeping tables stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_job_keeping') AS keeping, to_regclass('app.v2_saved_words_erasure') AS erasure")).rows[0]).toEqual({ keeping: null, erasure: null });
  // H1 MM-03: the resolver read policy stays absent outside the V2 database.
  expect((await admin.query("SELECT count(*)::int AS n FROM pg_policy WHERE polname = 'v2_audit_firm_resolver'")).rows[0].n).toBe(0);
  // V2-G1: the snag register stays absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_snag_owner') AS owner")).rows[0].owner).toBeNull();
  // V2-G2: handover versions stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_handover_version') AS handover")).rows[0].handover).toBeNull();
  // V2-G3: handover releases stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_handover_release') AS handover")).rows[0].handover).toBeNull();
  // V2-G4: handover link stops stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_handover_release_stop') AS stop")).rows[0].stop).toBeNull();
  // V2-G8: review requests stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_review_request') AS review")).rows[0].review).toBeNull();
  // V2-G9: aftercare offers stay absent outside the V2 database.
  expect((await admin.query("SELECT to_regclass('app.v2_aftercare_offer') AS aftercare")).rows[0].aftercare).toBeNull();
}, 60000);
afterAll(async () => {
  await closeTestPools(runtime, admin); await postgres?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function fixture(pack = false) {
  // Match the applications' server UTC date; delivery date remains independent.
  const asOf = new Date().toISOString().slice(0, 10);
  const day = (offset: number) => new Date(Date.parse(`${asOf}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const token = await issuePracticeSession(runtime), auth = await authenticatePracticeSession(runtime, token);
  const job = (await admin.query("SELECT id FROM app.job WHERE tenant_id=$1 AND practice_session_digest=$2 AND status='live'",
    [DEMO_TENANT_ID, auth.digest])).rows[0].id as string;
  const scope = randomUUID();
  await admin.query("INSERT INTO app.scope_identity(tenant_id,id,job_id,state) VALUES($1,$2,$3,'confirmed')",
    [DEMO_TENANT_ID, scope, job]);
  const materials = new MaterialApplication(runtime, token), orders = new PurchaseOrderApplication(runtime, token);
  const rate = { version: "material-rate-command.v1", merchantName: `Fictional supplier ${randomUUID()}`, sku: "AUDIT-1",
    description: "Synthetic item", pricePence: pack ? 20000 : 2000, priceUnit: pack ? "box" : "each", taxBasis: "net",
    effectiveFrom: day(0), effectiveTo: day(30), sourceLabel: "synthetic audit fixture", expectedVersion: 0,
    ...(pack ? { packEachQuantity: "10" } : {}) };
  const saved = await materials.addRate(rate);
  const requirement = await materials.addRequirement(job, { version: "material-requirement-command.v1", scopeItemId: scope,
    skuId: saved.skuId, quantity: "10", unit: "each", expectedRevision: 0 });
  const input = { version: "purchase-order-draft.v1", commandId: randomUUID(), requirementId: requirement.id, quantity: "10",
    unitPricePence: 2000, recipient: "orders@fictional.invalid", requiredDate: "2026-10-20", expectedRevision: 0 };
  const command = (order: Awaited<ReturnType<PurchaseOrderApplication["revise"]>>, recipient = input.recipient) => ({
    version: "purchase-order-placement.v1", command: { version: "command.v1", commandId: randomUUID(),
      commandType: "purchase_order.place", semanticKey: randomUUID(), actorMembershipId: auth.membershipId,
      subjectType: "purchase_order", subjectRef: order.id, action: { actionType: "purchase_order.simulate", recipient,
        contentHash: order.authorityHash, aggregateRevision: order.revision, amountPence: order.orderNetPence,
        currency: "GBP", policyVersion: "synthetic-po.v1", expiresAt: "2099-01-01T00:00:00Z" } } });
  return { job, materials, orders, input, rate, command, day, auth, saved, token };
}

async function effects(tenantId = DEMO_TENANT_ID) {
  const counts: Record<string, number> = {};
  for (const table of ["purchase_order_manual_attestation", "decision", "decision_resolution", "action_authorization", "purchase_order_placement", "audit_event",
    "action_outbox", "command_receipt", "watchdog_command_identity", "watchdog_command_result"]) {
    counts[table] = Number((await admin.query(`SELECT count(*) n FROM app.${table} WHERE tenant_id=$1`, [tenantId])).rows[0].n);
  }
  return counts;
}

describe("purchase-order audit with authenticated applications and PostgreSQL", () => {
  async function practiceManual() {
    const f = await fixture(), revision = await f.orders.revise(f.job, f.input);
    const request = { version: "merchant-order-screen.v1", kind: "manual", revisionId: revision.id,
      commandId: randomUUID(), supplierReference: `synthetic-${randomUUID()}` };
    return { ...f, request, application: new MerchantOrderApplication(runtime, f.token) };
  }
  it("records and replays the practice owner's own manual placement", async () => {
    const f = await practiceManual();
    const fact = await f.application.execute(f.job, f.request);
    expect(fact).toMatchObject({ fact: "owner_attestation", providerConfirmed: false, realExternalActions: 0 });
    const attestationId = (fact as { attestationId: string }).attestationId;
    expect((await admin.query("SELECT actor_membership_id FROM app.purchase_order_manual_attestation WHERE id=$1", [attestationId])).rows)
      .toEqual([{ actor_membership_id: f.auth.membershipId }]);
    const before = await effects();
    expect(await f.application.execute(f.job, f.request)).toEqual(fact);
    expect(await effects()).toEqual(before);
  });
  it("refuses a practice session whose membership is no longer an owner", async () => {
    const f = await practiceManual(), before = await effects();
    await admin.query("UPDATE app.membership SET role='admin' WHERE tenant_id=$1 AND id=$2", [DEMO_TENANT_ID, f.auth.membershipId]);
    try {
      const repo = new PurchaseOrderActionRepository(practiceMaterialPool(runtime, f.auth.digest));
      const { kind: _kind, ...request } = f.request;
      await expect(repo.attestManual(f.auth.context, { ...request, version: "manual-order-attestation.v1", jobId: f.job },
        { sessionDigest: f.auth.digest })).rejects.toThrow();
      await expect(f.application.execute(f.job, f.request)).rejects.toThrow();
      expect(await effects()).toEqual(before);
    } finally {
      await admin.query("UPDATE app.membership SET role='owner' WHERE tenant_id=$1 AND id=$2", [DEMO_TENANT_ID, f.auth.membershipId]);
    }
  });
  it("refuses a practice digest used for another tenant's order", async () => {
    const f = await practiceManual(), company = await darkFixture();
    const before = await effects(company.auth.context.tenantId), practiceBefore = await effects();
    const repo = new PurchaseOrderActionRepository(practiceMaterialPool(runtime, f.auth.digest));
    await expect(repo.attestManual(company.auth.context, company.manual, { sessionDigest: f.auth.digest })).rejects.toThrow();
    await expect(f.application.execute(company.job, { ...f.request, revisionId: company.revision.id })).rejects.toThrow();
    expect(await effects(company.auth.context.tenantId)).toEqual(before);
    expect(await effects()).toEqual(practiceBefore);
  });
  it("refuses another practice session's job even in the same tenant", async () => {
    const f = await practiceManual(), other = await practiceManual(), before = await effects();
    await expect(f.application.execute(other.job, other.request)).rejects.toThrow("NOT_FOUND");
    const repo = new PurchaseOrderActionRepository(practiceMaterialPool(runtime, f.auth.digest));
    const { kind: _kind, ...request } = other.request;
    await expect(repo.attestManual(f.auth.context, { ...request, version: "manual-order-attestation.v1", jobId: other.job },
      { sessionDigest: f.auth.digest })).rejects.toThrow();
    expect(await effects()).toEqual(before);
  });
  it("normalizes box agreement before purchase-order comparison", async () => {
    const f = await fixture(true);
    await f.orders.revise(f.job, f.input);
    expect((await f.orders.view(f.job)).order).toMatchObject({ orderNetPence: 20000, agreedNetPence: 20000, differencePence: 0 });
  });
  it.each(["future", "expired"])("purchase-order comparison excludes %s rate revisions", async period => {
    const f = await fixture();
    await f.materials.addRate({ ...f.rate, expectedVersion: 1, pricePence: 2500,
      effectiveFrom: period === "future" ? f.day(31) : f.day(-30),
      effectiveTo: period === "future" ? f.day(60) : f.day(-1) });
    await f.orders.revise(f.job, f.input);
    expect((await f.orders.view(f.job)).order).toMatchObject({ agreedNetPence: 20000, differencePence: 0 });
  });
  it("rejects fresh placement of superseded revision", async () => {
    const f = await fixture(), first = await f.orders.revise(f.job, f.input), command = f.command(first);
    await f.orders.revise(f.job, { ...f.input, commandId: randomUUID(), expectedRevision: 1, quantity: "11", recipient: "other@fictional.invalid" });
    const before = await effects();
    await expect(f.orders.place(f.job, command)).rejects.toThrow("PURCHASE_ORDER_AUTHORITY_STALE");
    expect(await effects()).toEqual(before);
  });
  it("refuses changed revision as replay of placed order", async () => {
    const f = await fixture(), first = await f.orders.revise(f.job, f.input), firstCommand = f.command(first);
    const placed = await f.orders.place(f.job, firstCommand);
    const original = (await admin.query(`SELECT p.revision_id,o.content_hash FROM app.purchase_order_placement p
      JOIN app.action_outbox o ON(o.tenant_id,o.id)=(p.tenant_id,p.outbox_action_id) WHERE p.tenant_id=$1 AND p.id=$2`,
      [DEMO_TENANT_ID, placed.placementId])).rows;
    const second = await f.orders.revise(f.job, { ...f.input, commandId: randomUUID(), expectedRevision: 1, quantity: "11", recipient: "other@fictional.invalid" });
    const before = await effects();
    await expect(f.orders.place(f.job, f.command(second, "other@fictional.invalid"))).rejects.toThrow("PURCHASE_ORDER_AUTHORITY_STALE");
    expect(await effects()).toEqual(before);
    expect((await admin.query(`SELECT p.revision_id,o.content_hash FROM app.purchase_order_placement p
      JOIN app.action_outbox o ON(o.tenant_id,o.id)=(p.tenant_id,p.outbox_action_id) WHERE p.tenant_id=$1 AND p.id=$2`,
      [DEMO_TENANT_ID, placed.placementId])).rows).toEqual(original);
    expect(original).toEqual([{ revision_id: first.id, content_hash: first.authorityHash }]);
    // A genuine receipt replay remains valid after later edits and writes nothing.
    expect(await f.orders.place(f.job, firstCommand)).toEqual(placed);
    expect(await effects()).toEqual(before);
  });
});


// Dark seam called directly with deterministic fakes; no HTTP or worker registration.
async function darkFixture() {
  const company = await meterCompany({ admin, runtime } as WorkFixture);
  const auth = { context: company.context, membershipId: company.actorId, digest: company.digest };
  const materialsRepo = new MaterialRepository(runtime), ordersRepo = new PurchaseOrderRepository(runtime);
  const materials = { addRequirement: (jobId: string, raw: any) => materialsRepo.addRequirement(auth.context, { ...raw, jobId }) };
  const orders = {
    revise: (jobId: string, raw: any) => ordersRepo.revise(auth.context, jobId, raw),
    place: (jobId: string, raw: any) => ordersRepo.place(auth.context, jobId, raw.command),
  };
  const today = new Date().toISOString().slice(0, 10);
  const saved = await materialsRepo.addRate(auth.context, { merchantName: `Fictional ${randomUUID()}`, sku: "SESSION-1",
    description: "Synthetic", pricePence: 2000, priceUnit: "each", taxBasis: "net", effectiveFrom: today,
    sourceLabel: "Synthetic session fixture", expectedVersion: 0 });
  const requirement = await materials.addRequirement(company.jobId, { scopeItemId: company.scopeId, skuId: saved.skuId,
    quantity: "10", unit: "each", expectedRevision: 0 });
  const input = { version: "purchase-order-draft.v1" as const, commandId: randomUUID(), requirementId: requirement.id,
    quantity: "10", unitPricePence: 2000, recipient: "orders@fictional.invalid", requiredDate: "2030-02-15", expectedRevision: 0 };
  const command = (order: any) => ({ command: { version: "command.v1", commandId: randomUUID(), commandType: "purchase_order.place",
    semanticKey: randomUUID(), actorMembershipId: auth.membershipId, subjectType: "purchase_order", subjectRef: order.id,
    action: { actionType: "purchase_order.simulate", recipient: input.recipient, contentHash: order.authorityHash,
      aggregateRevision: order.revision, amountPence: order.orderNetPence, currency: "GBP", policyVersion: "synthetic-po.v1", expiresAt: "2099-01-01T00:00:00Z" } } });
  const f = { auth, job: company.jobId, materials, orders, input, saved, command };
  const revision = await orders.revise(f.job, input);
  const scoped = runtime;
  const repo = new PurchaseOrderActionRepository(scoped);
  const scope = { version: "merchant-order-scope.v1", jobId: f.job, revisionId: revision.id };
  const preview = await repo.preview(f.auth.context, scope);
  const approved = { version: "command.v1", commandId: randomUUID(), commandType: "purchase_order.send.dark",
    semanticKey: `merchant-order:${f.job}:${revision.id}`, actorMembershipId: f.auth.membershipId,
    subjectType: "purchase_order", subjectRef: revision.id,
    action: { actionType: "purchase_order.send.dark", recipient: preview.order.recipient, contentHash: preview.contentHash,
      aggregateRevision: revision.revision, amountPence: preview.amountPence, currency: "GBP", policyVersion: "dark-merchant-order.v1",
      expiresAt: "2099-01-01T00:00:00Z" } };
  const port = new FakeMerchantOrderPort();
  const executor = new ActionExecutor(scoped, new Map([[port.name, port]]), { emit() {} });
  const manual = { version: "manual-order-attestation.v1", jobId: f.job, revisionId: revision.id,
    commandId: randomUUID(), supplierReference: `synthetic-${randomUUID()}` };
  return { ...f, revision, repo, scope, preview, approved, port, executor, manual };
}

// Main's practice-session dark fixture (pre-catch-up darkFixture), kept for the session-owned hiding check.
async function practiceDarkFixture() {
  const f = await fixture(), revision = await f.orders.revise(f.job, f.input);
  const scoped = practiceMaterialPool(runtime, f.auth.digest);
  const repo = new PurchaseOrderActionRepository(scoped);
  const scope = { version: "merchant-order-scope.v1", jobId: f.job, revisionId: revision.id };
  const preview = await repo.preview(f.auth.context, scope);
  const approved = { version: "command.v1", commandId: randomUUID(), commandType: "purchase_order.send.dark",
    semanticKey: `merchant-order:${f.job}:${revision.id}`, actorMembershipId: f.auth.membershipId,
    subjectType: "purchase_order", subjectRef: revision.id,
    action: { actionType: "purchase_order.send.dark", recipient: preview.order.recipient, contentHash: preview.contentHash,
      aggregateRevision: revision.revision, amountPence: preview.amountPence, currency: "GBP", policyVersion: "dark-merchant-order.v1",
      expiresAt: "2099-01-01T00:00:00Z" } };
  const manual = { version: "manual-order-attestation.v1", jobId: f.job, revisionId: revision.id,
    commandId: randomUUID(), supplierReference: `synthetic-${randomUUID()}` };
  return { ...f, revision, repo, scope, preview, approved, manual };
}

describe("M2-1 dark approved merchant action on PostgreSQL", () => {
  it("upgrades main with a pre-existing order intact and needs no backfill", async () => {
    expect((await admin.query("SELECT id FROM app.purchase_order_revision WHERE tenant_id=$1 AND id=$2",
      [DEMO_TENANT_ID, upgradeRevisionId])).rows).toEqual([{ id: upgradeRevisionId }]);
  });
  it("keeps session-owned order material hidden from unscoped and other-session readers", async () => {
    const f = await practiceDarkFixture();
    const otherToken = await issuePracticeSession(runtime);
    const other = await authenticatePracticeSession(runtime, otherToken);
    const before = await effects();
    for (const pool of [runtime, practiceMaterialPool(runtime, other.digest)]) {
      const repo = new PurchaseOrderActionRepository(pool);
      await expect(repo.preview(f.auth.context, f.scope)).rejects.toThrow("ORDER_AUTHORITY_STALE");
      await expect(repo.approve(f.auth.context, f.scope, f.approved)).rejects.toThrow("ORDER_AUTHORITY_STALE");
      await expect(repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest })).rejects.toThrow("ORDER_AUTHORITY_STALE");
    }
    expect(await effects()).toEqual(before);
    expect((await f.repo.preview(f.auth.context, f.scope)).contentHash).toBe(f.preview.contentHash);
  });
  it("concurrent confirmation and executor replay commit one effect and one fake merchant order", async () => {
    const f = await darkFixture();
    const [one, two] = await Promise.all([f.repo.approve(f.auth.context, f.scope, f.approved),
      f.repo.approve(f.auth.context, f.scope, f.approved)]);
    expect(two).toEqual(one);
    await Promise.all([f.executor.execute(f.auth.context, one.outboxActionId), f.executor.execute(f.auth.context, one.outboxActionId)]);
    expect(f.port.placedCount).toBe(1);
    expect((await admin.query("SELECT status FROM app.action_outbox WHERE tenant_id=$1 AND id=$2",
      [f.auth.context.tenantId, one.outboxActionId])).rows[0].status).toBe("succeeded");
    await expect(f.orders.revise(f.job, { ...f.input, commandId: randomUUID(), expectedRevision: 1, quantity: "11" })).rejects.toThrow("ORDER_ALREADY_COMMITTED");
  });
  it("checked completion rejects a full artifact bound to a false revision authority and rolls back", async () => {
    const f = await darkFixture();
    // Simulate an application read bug. All commands, grants, outbox writes and
    // completion predicates still execute on real PostgreSQL as the runtime role.
    const scoped = runtime;
    const spoofed = { connect: async () => {
      const client = await scoped.connect();
      return { release: () => client.release(), query: async (sql: string, values?: unknown[]) => {
        const result = await client.query(sql, values);
        if (sql.startsWith("SELECT r.id,r.draft_id")) {
          return { ...result, rows: result.rows.map(row => ({ ...row, authority_hash: "f".repeat(64) })) };
        }
        return result;
      } };
    } } as unknown as Pool;
    const repo = new PurchaseOrderActionRepository(spoofed);
    const preview = await repo.preview(f.auth.context, f.scope);
    expect(preview.order.revisionAuthorityHash).not.toBe(f.revision.authorityHash);
    const before = await effects(f.auth.context.tenantId);
    await expect(repo.approve(f.auth.context, f.scope, { ...f.approved,
      action: { ...f.approved.action, contentHash: preview.contentHash } })).rejects.toThrow("AUTHORIZATION_INVALID");
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
    const valid = await f.repo.approve(f.auth.context, f.scope, f.approved);
    await assertV3AuditChain(admin, f.auth.context.tenantId);
    expect(valid).toMatchObject({ environment: "synthetic_demo", realExternalActions: 0 });
    expect((await admin.query(`SELECT version,actor_ref,payload->'references'->>'auditActorKind' actor_kind,payload->'references'->>'auditTrust' trust FROM app.audit_event
      WHERE tenant_id=$1 AND event_type='command.succeeded' AND payload->'references'->>'commandId'=$2`,
      [f.auth.context.tenantId, f.approved.commandId])).rows).toEqual([{ version: "audit.v3", actor_ref: `membership:${f.approved.actorMembershipId}`, actor_kind: "bound_member", trust: "checked_operation" }]);
  });
  it("changed quantity cancels the queued old authority before any fake delivery", async () => {
    const f = await darkFixture(), queued = await f.repo.approve(f.auth.context, f.scope, f.approved);
    await f.orders.revise(f.job, { ...f.input, commandId: randomUUID(), expectedRevision: 1, quantity: "11" });
    await f.executor.execute(f.auth.context, queued.outboxActionId);
    expect(f.port.placedCount).toBe(0);
    expect((await admin.query("SELECT status FROM app.action_outbox WHERE tenant_id=$1 AND id=$2",
      [f.auth.context.tenantId, queued.outboxActionId])).rows[0].status).toBe("cancelled");
  });
  it("changed semantic payload and wrong-job/cross-tenant ids fail without another effect", async () => {
    const f = await darkFixture(); await f.repo.approve(f.auth.context, f.scope, f.approved);
    const before = await effects(f.auth.context.tenantId);
    await expect(f.repo.approve(f.auth.context, f.scope, { ...f.approved, action: { ...f.approved.action, amountPence: 1 } })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    await expect(f.repo.approve(f.auth.context, f.scope, { ...f.approved, commandId: randomUUID(), action: { ...f.approved.action, amountPence: 1 } })).rejects.toThrow("COMMAND_CONFLICT");
    await expect(f.repo.preview(f.auth.context, { ...f.scope, jobId: randomUUID() })).rejects.toThrow();
    await expect(f.repo.preview(testTenantContext(randomUUID()), f.scope)).rejects.toThrow();
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
  });
  async function sessionFor(f: Awaited<ReturnType<typeof darkFixture>>, role = "owner", tenantId = f.auth.context.tenantId) {
    const user = randomUUID(), actor = randomUUID(), digest = createHash("sha256").update(randomUUID()).digest("hex");
    await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [user]);
    await admin.query(`INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role)
      SELECT tenant_id,$1,account_id,$2,$3 FROM app.membership WHERE tenant_id=$4 LIMIT 1`, [actor,user,role,tenantId]);
    await admin.query("INSERT INTO identity.membership_locator(user_id,tenant_id,membership_id) VALUES($1,$2,$3)", [user,tenantId,actor]);
    await admin.query("INSERT INTO identity.user_email(email,user_id) VALUES($1,$2)", [`${user}@fictional.invalid`,user]);
    await admin.query(`INSERT INTO identity.session(id,user_id,environment,token_digest,csrf_token,expires_at)
      VALUES($1,$2,'synthetic_demo',$3,$4,clock_timestamp()+interval '1 hour')`, [randomUUID(),user,digest,randomUUID()]);
    return { actor, digest, context: verifiedTenantContextFromMembership({ tenantId, membershipId: actor, identityUserId: user } as AuthenticatedMembership, { kind: "real", credential: digest }) };
  }
  it("the session alone supplies the recorded actor, including another owner's session and replay conflicts", async () => {
    const f = await darkFixture(), other = await sessionFor(f);
    const before = await effects(f.auth.context.tenantId);
    await expect(f.repo.attestManual(f.auth.context, f.manual,
      { sessionDigest: f.auth.digest, actorMembershipId: other.actor })).rejects.toThrow();
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
    // ORDER_OTHER_OWNER_BINDING: bind the very session whose actor must be recorded.
    const fact = await f.repo.attestManual(other.context, f.manual, { sessionDigest: other.digest });
    expect((await admin.query("SELECT actor_membership_id FROM app.purchase_order_manual_attestation WHERE id=$1", [fact.attestationId])).rows)
      .toEqual([{ actor_membership_id: other.actor }]);
    expect((await admin.query("SELECT actor_ref FROM app.audit_event WHERE tenant_id=$1 AND event_type='purchase_order.manual_attested'", [f.auth.context.tenantId])).rows)
      .toEqual([{ actor_ref: `membership:${other.actor}` }]);
    await expect(f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await f.repo.attestManual(other.context, f.manual, { sessionDigest: other.digest })).toEqual(fact);
  });

  it.each(["revoked", "expired", "forged"])("%s practice digest refuses with no attestation or audit", async boundary => {
    const f = await fixture(), revision = await f.orders.revise(f.job, f.input);
    // Keep the real material scope, so RLS cannot mask a missing actor digest check.
    const pool = practiceMaterialPool(runtime, f.auth.digest), repo = new PurchaseOrderActionRepository(pool);
    const manual = { version: "manual-order-attestation.v1", jobId: f.job, revisionId: revision.id,
      commandId: randomUUID(), supplierReference: `synthetic-${randomUUID()}` };
    expect((await repo.preview(f.auth.context, { version: "merchant-order-scope.v1", jobId: f.job, revisionId: revision.id })).order.revisionId)
      .toBe(revision.id);
    const token = boundary === "forged" ? randomUUID() : f.token;
    const digest = createHash("sha256").update(token).digest("hex");
    if (boundary === "revoked") await admin.query("UPDATE control_plane.practice_session SET revoked_at=clock_timestamp() WHERE token_digest=$1", [digest]);
    if (boundary === "expired") await admin.query("UPDATE control_plane.practice_session SET expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1", [digest]);
    const before = await effects();
    await expect(repo.attestManual(f.auth.context, manual, { sessionDigest: digest })).rejects.toThrow("ORDER_ACTION_INVALID");
    expect(await effects()).toEqual(before);
    // Bypass TypeScript validation too: the practice bridge must not resolve an actor. Since LP-6b a revoked or
    // expired session is already refused when the request is bound, before the bridge runs.
    const bridge = withTenant(pool, f.auth.context, db => db.$client.query(
      "SELECT * FROM app.authenticate_practice_session($1,$2)", [digest, f.auth.context.tenantId]));
    if (boundary === "forged") expect((await bridge).rows).toEqual([]);
    else await expect(bridge).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await effects()).toEqual(before);
    const { jobId: _jobId, ...request } = manual;
    await expect(new MerchantOrderApplication(runtime, token).execute(f.job,
      { ...request, version: "merchant-order-screen.v1", kind: "manual" })).rejects.toThrow("UNAUTHENTICATED");
    expect(await effects()).toEqual(before);
  });
  it.each(["revoked_session", "expired_session", "revoked_owner", "expired_owner", "admin", "finance", "foreign", "missing", "malformed"])("%s refuses with no attestation or audit", async boundary => {
    const f = await darkFixture(), other = await sessionFor(f, ["admin","finance"].includes(boundary) ? boundary : "owner");
    let digest: string | undefined = other.digest;
    if (boundary === "revoked_session") await admin.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=$1", [digest]);
    if (boundary === "expired_session") await admin.query("UPDATE identity.session SET expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1", [digest]);
    if (boundary === "revoked_owner") await admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE id=$1", [other.actor]);
    if (boundary === "expired_owner") await admin.query("UPDATE app.membership SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [other.actor]);
    if (boundary === "foreign") digest = (await darkFixture()).auth.digest;
    if (boundary === "missing") digest = undefined;
    if (boundary === "malformed") digest = "bad";
    const before = await effects(f.auth.context.tenantId);
    await expect(f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: digest! })).rejects.toThrow();
    // Attack the database wrapper as runtime too, bypassing TypeScript validation.
    await expect(withTenant(runtime, f.auth.context, db => db.$client.query(
      "SELECT app.order_attestation_actor($1,$2)", [f.auth.context.tenantId,digest ?? null]))).rejects.toThrow("ORDER_ACTION_INVALID");
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
  });
  it("keeps the identity bridge private and exposes only the narrow actor lookup", async () => {
    expect((await admin.query(`SELECT
      has_function_privilege('jobguard_runtime','app.order_attestation_actor(uuid,text)','EXECUTE') narrow,
      has_function_privilege('jobguard_runtime','app.mon1_company_actor(uuid,text)','EXECUTE') bridge,
      has_function_privilege('jobguard_infrastructure','app.order_attestation_actor(uuid,text)','EXECUTE') infrastructure`)).rows)
      .toEqual([{ narrow:true, bridge:false, infrastructure:false }]);
  });
  it("a transient database check failure leaves the order pending without an audit outcome", async () => {
    const f = await darkFixture(), queued = await f.repo.approve(f.auth.context, f.scope, f.approved);
    const workerPool = await outboundWorkerPool(runtime);
    const pool = { connect: async () => {
      const client = await workerPool.connect();
      return { release: () => client.release(), query: (sql: string, values?: unknown[]) => {
        if (sql.includes("SELECT app.claim_worker_action")) throw new Error("synthetic connection failure");
        return client.query(sql,values);
      } };
    } } as unknown as Pool;
    const before = await effects(f.auth.context.tenantId);
    await expect(new WorkerActionExecutor(pool,new Map([[f.port.name,f.port]]),{emit(){}}).execute(queued.outboxActionId))
      .rejects.toThrow("synthetic connection failure");
    expect((await admin.query("SELECT status FROM app.action_outbox WHERE id=$1", [queued.outboxActionId])).rows).toEqual([{status:"pending"}]);
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
    expect(f.port.placedCount).toBe(0);
  });
  it("a job leaving live cancels once on PostgreSQL without an aborted transaction or adapter call", async () => {
    const f = await darkFixture(), queued = await f.repo.approve(f.auth.context, f.scope, f.approved);
    await admin.query("UPDATE app.job SET status='invoiced' WHERE tenant_id=$1 AND id=$2", [f.auth.context.tenantId,f.job]);
    await f.executor.execute(f.auth.context, queued.outboxActionId);
    await f.executor.execute(f.auth.context, queued.outboxActionId);
    expect((await admin.query("SELECT status FROM app.action_outbox WHERE id=$1", [queued.outboxActionId])).rows).toEqual([{status:"cancelled"}]);
    expect((await admin.query("SELECT payload FROM app.audit_event WHERE tenant_id=$1 AND subject_ref=$2 AND event_type='outbox.cancelled'", [f.auth.context.tenantId,queued.outboxActionId])).rows)
      .toEqual([expect.objectContaining({payload: expect.objectContaining({ references: expect.objectContaining({ reason: "order_authority_stale" }) })})]);
    expect(f.port.placedCount).toBe(0);
    await expect(operateOutbox(runtime, f.auth.context, queued.outboxActionId, "retry", true)).rejects.toThrow("UNSAFE_OUTBOX_COMMAND");
  });
  it("refuses another active owner's supplied id without recording an attestation or audit", async () => {
    const f = await darkFixture(), otherOwner = randomUUID(), otherIdentity = randomUUID();
    await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [otherIdentity]);
    await admin.query(`INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role)
      SELECT tenant_id,$1,account_id,$2,'owner' FROM app.membership WHERE tenant_id=$3 AND id=$4`,
      [otherOwner, otherIdentity, f.auth.context.tenantId, f.auth.membershipId]);
    const before = await effects(f.auth.context.tenantId);
    await expect(f.repo.attestManual(f.auth.context, { ...f.manual, actorMembershipId: otherOwner }, { sessionDigest: f.auth.digest })).rejects.toThrow();
    expect(await effects(f.auth.context.tenantId)).toEqual(before);
    expect((await admin.query("SELECT count(*)::int n FROM app.purchase_order_manual_attestation WHERE tenant_id=$1 AND job_id=$2",
      [f.auth.context.tenantId, f.job])).rows[0].n).toBe(0);
  });
  it("rechecks a verified session's owner membership after revocation, even on replay", async () => {
    const f = await darkFixture();
    await f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest });
    const before = await effects(f.auth.context.tenantId);
    await admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",
      [f.auth.context.tenantId, f.auth.membershipId]);
    try {
      await expect(f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest })).rejects.toThrow("ORDER_ACTION_INVALID");
      await expect(f.repo.attestManual(f.auth.context, { ...f.manual, commandId: randomUUID() }, { sessionDigest: f.auth.digest })).rejects.toThrow("ORDER_ACTION_INVALID");
      expect(await effects(f.auth.context.tenantId)).toEqual(before);
      expect((await admin.query("SELECT count(*)::int n FROM app.purchase_order_manual_attestation WHERE tenant_id=$1 AND job_id=$2",
        [f.auth.context.tenantId, f.job])).rows[0].n).toBe(1);
    } finally {
      await admin.query("UPDATE app.membership SET revoked_at=NULL WHERE tenant_id=$1 AND id=$2",
        [f.auth.context.tenantId, f.auth.membershipId]);
    }
  });
  it("manual placement is append-only, replayable, and mutually exclusive with either send route", async () => {
    const f = await darkFixture(), before = await effects(f.auth.context.tenantId);
    const [fact, concurrent] = await Promise.all([
      f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest }),
      f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest }),
    ]);
    expect(concurrent).toEqual(fact);
    const nextDigest = createHash("sha256").update(randomUUID()).digest("hex");
    await admin.query(`INSERT INTO identity.session(id,user_id,environment,token_digest,csrf_token,expires_at)
      SELECT $1,user_id,'synthetic_demo',$2,$3,clock_timestamp()+interval '1 hour'
      FROM identity.session WHERE token_digest=$4`, [randomUUID(),nextDigest,randomUUID(),f.auth.digest]);
    expect(await f.repo.attestManual(await testBoundTenantContext(admin,f.auth.context.tenantId,f.auth.membershipId,nextDigest), f.manual, { sessionDigest: nextDigest })).toEqual(fact);
    expect((await effects(f.auth.context.tenantId)).purchase_order_manual_attestation).toBe(before.purchase_order_manual_attestation! + 1);
    expect((await effects(f.auth.context.tenantId)).audit_event).toBe(before.audit_event! + 1);
    expect(await f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest })).toEqual(fact);
    expect((await admin.query("SELECT actor_membership_id FROM app.purchase_order_manual_attestation WHERE tenant_id=$1 AND id=$2",
      [f.auth.context.tenantId, fact.attestationId])).rows).toEqual([{ actor_membership_id: f.auth.membershipId }]);
    expect((await admin.query(`SELECT actor_ref FROM app.audit_event WHERE tenant_id=$1 AND event_type='purchase_order.manual_attested'
      AND payload->'references'->>'attestationId'=$2`, [f.auth.context.tenantId, fact.attestationId])).rows)
      .toEqual([{ actor_ref: `membership:${f.auth.membershipId}` }]);
    expect((await effects(f.auth.context.tenantId)).action_outbox).toBe(before.action_outbox);
    expect((await effects(f.auth.context.tenantId)).action_authorization).toBe(before.action_authorization);
    await expect(f.repo.approve(f.auth.context, f.scope, f.approved)).rejects.toThrow("ORDER_ALREADY_COMMITTED");
    await expect(f.orders.place(f.job, f.command(f.revision))).rejects.toThrow("ORDER_ALREADY_COMMITTED");
    await expect(withTenant(runtime, f.auth.context, db => db.$client.query("UPDATE app.purchase_order_manual_attestation SET supplier_reference_hash=$1 WHERE tenant_id=$2",
      ["a".repeat(64), f.auth.context.tenantId]))).rejects.toThrow(/permission denied/u);
    await expect(withTenant(runtime, f.auth.context, db => db.$client.query("DELETE FROM app.purchase_order_manual_attestation WHERE tenant_id=$1",
      [f.auth.context.tenantId]))).rejects.toThrow(/permission denied/u);
  });
  it("one supplier reference cannot attest two drafts at the same merchant", async () => {
    const f = await darkFixture(); await f.repo.attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest });
    const nextScope = randomUUID();
    await admin.query("INSERT INTO app.scope_identity(tenant_id,id,job_id,state) VALUES($1,$2,$3,'confirmed')", [f.auth.context.tenantId, nextScope, f.job]);
    const requirement = await f.materials.addRequirement(f.job, { version: "material-requirement-command.v1", scopeItemId: nextScope,
      skuId: f.saved.skuId, quantity: "1", unit: "each", expectedRevision: 0 });
    const revision = await f.orders.revise(f.job, { ...f.input, commandId: randomUUID(), requirementId: requirement.id });
    await expect(f.repo.attestManual(f.auth.context, { ...f.manual, commandId: randomUUID(), revisionId: revision.id }, { sessionDigest: f.auth.digest })).rejects.toThrow("ORDER_ALREADY_COMMITTED");
    expect((await admin.query("SELECT count(*)::int n FROM app.purchase_order_manual_attestation WHERE tenant_id=$1 AND merchant_id=$2",
      [f.auth.context.tenantId, f.saved.merchantId])).rows[0].n).toBe(1);
  });
  it("cancellation never becomes a retry or a second placement", async () => {
    const f = await darkFixture(), queued = await f.repo.approve(f.auth.context, f.scope, f.approved);
    await operateOutbox(runtime, f.auth.context, queued.outboxActionId, "cancel");
    await f.executor.execute(f.auth.context, queued.outboxActionId);
    await expect(operateOutbox(runtime, f.auth.context, queued.outboxActionId, "retry", true)).rejects.toThrow("UNSAFE_OUTBOX_COMMAND");
    expect(f.port.placedCount).toBe(0);
  });
});

// Use a template copy of fully migrated fictional data, as in the mandate gate
// suite. The database name, rather than a caller-controlled mode, is the boundary.
it("refuses direct manual attestations outside the demo database; dropping the gate admits the same insert", async () => {
  const f = await darkFixture();
  const id = randomUUID(), commandId = randomUUID();
  const insert = async (db: Pick<PoolClient, "query">) => {
    await db.query(`INSERT INTO app.watchdog_command_identity(tenant_id,command_id,job_id,command_type,request_hash)
      VALUES($1,$2,$3,'purchase_order.attest_manual',$4)`, [f.auth.context.tenantId, commandId, f.job, "a".repeat(64)]);
    expect((await db.query("SELECT app.current_tenant() tenant")).rows).toEqual([{ tenant:f.auth.context.tenantId }]);
    return db.query(`INSERT INTO app.purchase_order_manual_attestation(id,tenant_id,job_id,draft_id,revision_id,
      merchant_id,actor_membership_id,command_id,supplier_reference_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [id, f.auth.context.tenantId, f.job, f.preview.order.draftId, f.revision.id,
        f.preview.order.merchantId, f.auth.membershipId, commandId, "b".repeat(64)]);
  };
  const { host, port, password } = (admin as unknown as { options: { host: string; port: number; password: string } }).options;
  const base = { host, port, password };
  await closeWorkerFixtureDatabase(admin);
  await closeTestPools(runtime, admin);
  const control = new Pool({ ...base, user: "postgres", database: "postgres", max: 1 });
  try { await control.query("CREATE DATABASE jobguard_order_attestation_outside TEMPLATE jobguard_synthetic_demo"); }
  finally {
    await control.end();
    admin = new Pool({ ...base, user: "postgres", database: "jobguard_synthetic_demo" });
    runtime = new Pool({ ...base, user: "jobguard_runtime", database: "jobguard_synthetic_demo", max: 5 });
  }
  const outside = new Pool({ ...base, user: "postgres", database: "jobguard_order_attestation_outside", max: 1 });
  const outsideRuntime = new Pool({ ...base, user: "jobguard_runtime", database: "jobguard_order_attestation_outside", max: 1 });
  const counts = async () => (await outside.query(`SELECT
    (SELECT count(*) FROM app.purchase_order_manual_attestation)::int attestations,
    (SELECT count(*) FROM app.watchdog_command_identity)::int commands`)).rows;
  try {
    expect((await outside.query("SELECT current_database() name")).rows[0].name).toBe("jobguard_order_attestation_outside");
    const context = await testBoundTenantContext(outside, f.auth.context.tenantId, f.auth.membershipId);
    const before = await counts();
    await expect(withTenant(outsideRuntime, context, db => insert(db.$client)))
      .rejects.toMatchObject({ message: "MODE_FORBIDDEN", code: "42501" });
    expect(await counts()).toEqual(before);
    expect((await outside.query("SELECT id FROM app.purchase_order_manual_attestation WHERE id=$1", [id])).rows).toEqual([]);

    // Scratch mutation: the exact insert succeeds without this trigger. Rollback
    // restores both the trigger and every inserted row even if an assertion fails.
    await rolledBack(outside, async db => {
      await db.query("DROP TRIGGER a_manual_attestation_synthetic ON app.purchase_order_manual_attestation");
      await db.query("SET LOCAL ROLE jobguard_runtime");
      await bindIssuedCredential(db, context);
      expect((await db.query("SELECT app.lp11_policy_tenant() tenant")).rows).toEqual([{ tenant:f.auth.context.tenantId }]);
      expect((await db.query(`SELECT roles::text[],qual,with_check FROM pg_policies
        WHERE schemaname='app' AND tablename='purchase_order_manual_attestation'`)).rows).toEqual([{
        roles:["jobguard_runtime"],
        qual:"(tenant_id = (NULLIF((( SELECT app.lp11_policy_tenant() AS lp11_policy_tenant))::text, ''::text))::uuid)",
        with_check:"(tenant_id = (NULLIF((( SELECT app.lp11_policy_tenant() AS lp11_policy_tenant))::text, ''::text))::uuid)",
      }]);
      expect((await insert(db)).rows).toEqual([{ id }]);
    });
    expect(await counts()).toEqual(before);
    await expect(withTenant(outsideRuntime, context, db => insert(db.$client)))
      .rejects.toMatchObject({ message: "MODE_FORBIDDEN", code: "42501" });
    expect(await counts()).toEqual(before);
  } finally { await closeTestPools(outsideRuntime, outside); }

  // The normal session-bound repository still attests in the synthetic database.
  const fact = await new PurchaseOrderActionRepository(runtime).attestManual(f.auth.context, f.manual, { sessionDigest: f.auth.digest });
  expect((await admin.query("SELECT actor_membership_id FROM app.purchase_order_manual_attestation WHERE id=$1", [fact.attestationId])).rows)
    .toEqual([{ actor_membership_id: f.auth.membershipId }]);
});

// V2-K4 deferral: 2019_automatic_chasing.sql is a checked local-bootstrap migration,
// outside MIGRATION_URLS and this production-schema PO upgrade harness. Its real
// PostgreSQL audit/RLS/upgrade coverage is tools/v2/chasing.integration.test.mjs;
// expected catalogs are tools/v2/proofs/2019_automatic_chasing.proof.json.
// V2-K6A migration deferral: tools/v2/migrations/2132_v2_inbound_mail.sql is
// installed only by the identity-checked V2 bootstrap, outside migrate(). This
// predecessor purchase-order suite deliberately does not install local V2 tables.
// Its forced-RLS, second-firm and rollback proof runs in the full V2 seed suite:
// tools/v2/seed.integration.test.mjs, "K6A forwards fixtures, holds real files, ...".
