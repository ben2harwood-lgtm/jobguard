// QW-2 site day sources on real PostgreSQL: right day, right job, right tenant.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { siteDayOfV1, siteDayWindowV1 } from "@jobguard/core";
import { createFinalCheckFixture, closeFinalCheckFixture, seedFinalCheckJob, type FinalCheckFixture } from "./final-check-fixture.js";
import { insertVariationProposal } from "../src/variation-repository.js";
import { withTenant } from "../src/tenant-context.js";
import { SiteDaySummaryRepository } from "../src/site-day-summary-repository.js";
import { workTenant } from "./job-work-state-fixtures.js";
import { testBoundTenantContext } from "./tenant-context-test-utils.js";

let f: FinalCheckFixture;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); f = await createFinalCheckFixture(); }, 120000);
afterAll(async () => { await closeFinalCheckFixture(f); vi.unstubAllEnvs(); });

// The window comes from the real clock, so rows are placed from its start, not from "now": a photo at now - 60 s fell in
// the previous site day when the test ran in the first minute after 18:00 UK (#1877, 1 Jan 2027). Rows written at the
// database's "now" (the variation) stay inside because a window about to close is skipped.
async function today() {
  let window = siteDayWindowV1(siteDayOfV1(new Date()));
  const left = Date.parse(window.closesAt) - Date.now();
  if (left < 60_000) {
    await new Promise(resolve => setTimeout(resolve, left + 1_000));
    window = siteDayWindowV1(siteDayOfV1(new Date()));
  }
  return window;
}
const inside = (window: { startsAt: string }, afterMs: number) => new Date(Date.parse(window.startsAt) + afterMs).toISOString();
async function photo(tenantId: string, jobId: string, scopeItemId: string, at: string, contentType = "image/jpeg") {
  const id = randomUUID(), version = randomUUID(), sha = "d".repeat(64);
  await workTenant(f.admin, tenantId, async db => {
    await db.query(`INSERT INTO app.evidence_upload(tenant_id,id,job_id,scope_item_id,object_key,expected_sha256,expected_content_type,maximum_bytes,retention_class,expires_at,state,object_version_id,server_received_at,server_verified_at)
      VALUES($1,$2::uuid,$3,$4,$2::text,$5,$7,100,'standard_evidence',$6::timestamptz+interval '1 day','verified',$8,$6,$6)`, [tenantId, id, jobId, scopeItemId, sha, at, contentType, version]);
    await db.query(`INSERT INTO app.evidence_object(tenant_id,id,upload_id,job_id,scope_item_id,kind,evidence_type,object_key,object_version_id,sha256,byte_length,content_type,retention_class,server_received_at,server_verified_at)
      VALUES($1,$2::uuid,$2::uuid,$3,$4,'original','completion_photo',$2::text,$5,$6,80,$8,'standard_evidence',$7,$7)`, [tenantId, id, jobId, scopeItemId, version, sha, at, contentType]);
  });
  return id;
}

it("collects the day's extras, photos and progress, and nothing from outside the window", async () => {
  const a = await seedFinalCheckJob(f), window = await today(), repository = new SiteDaySummaryRepository(f.runtime);
  const variationId = randomUUID();
  await withTenant(f.runtime, a.context, db => insertVariationProposal(db, a.tenantId, { version: "variation-proposal.v1", id: variationId, jobId: a.jobId, scopeItemId: variationId, existingScopeItemId: null, lineageParentScopeItemId: null, captureKind: "text", captureText: "Fictional rotten joist", description: "Fictional rotten joist", suggestion: null }));
  const kept = await photo(a.tenantId, a.jobId, a.scopeItemId, inside(window, 1_000));
  await photo(a.tenantId, a.jobId, a.scopeItemId, new Date(Date.parse(window.startsAt) - 1).toISOString());
  await photo(a.tenantId, a.jobId, a.scopeItemId, inside(window, 2_000), "text/plain; charset=utf-8");
  const sources = await repository.sources(a.context, a.jobId, window);
  expect(sources.issues).toEqual([{ variationId, description: "Fictional rotten joist", at: expect.any(String) }]);
  expect(sources.photos.map(p => p.evidenceId)).toEqual([kept]);
  expect(sources.workDone.every(item => item.at >= window.startsAt && item.at < window.closesAt)).toBe(true);
  const earlier = siteDayWindowV1("2020-01-01");
  expect(await repository.sources(a.context, a.jobId, earlier)).toEqual({ workDone: [], issues: [], deliveries: [], photos: [] });
});

it("never shows another job's or another tenant's rows", async () => {
  const a = await seedFinalCheckJob(f), b = await seedFinalCheckJob(f), window = await today(), repository = new SiteDaySummaryRepository(f.runtime);
  await photo(b.tenantId, b.jobId, b.scopeItemId, inside(window, 1_000));
  expect((await repository.sources(a.context, a.jobId, window)).photos).toEqual([]);
  const tenant = randomUUID(), user = randomUUID(), account = randomUUID(), member = randomUUID();
  await f.admin.query("INSERT INTO control_plane.tenant(id) VALUES($1)", [tenant]);
  await f.admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [user]);
  await f.admin.query("INSERT INTO app.account(id,tenant_id,name) VALUES($1,$2,'Fictional other builder')", [account, tenant]);
  await f.admin.query("INSERT INTO app.membership(id,tenant_id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'owner')", [member, tenant, account, user]);
  const other = await testBoundTenantContext(f.admin, tenant, member);
  expect(await repository.sources(other, b.jobId, window)).toEqual({ workDone: [], issues: [], deliveries: [], photos: [] });
});

async function delivery(tenantId: string, jobId: string, at: string, number: string, held = false) {
  const id = randomUUID();
  await workTenant(f.admin, tenantId, db => db.query("INSERT INTO app.supplier_document(id,tenant_id,job_id,supplier_context,document_type,document_number,content_hash,status,hold_reason,created_at) VALUES($1,$2,$3,'fictional-merchant','delivery',$4,$5,$6,$7,$8)", [id, tenantId, jobId, number, randomUUID().replaceAll("-", "").padEnd(64, "0"), held ? "held" : "ready", held ? "Merchant review: changed delivery" : null, at]));
  return id;
}

it("moves activity at 18:00 UK time to the next day, across the March clock change, for deliveries, photos and work done", async () => {
  const a = await seedFinalCheckJob(f), repository = new SiteDaySummaryRepository(f.runtime);
  const day = siteDayWindowV1("2026-03-29"), next = siteDayWindowV1("2026-03-30");
  expect(day.closesAt).toBe("2026-03-29T17:00:00.000Z");
  const before = "2026-03-29T16:59:59.999Z", atSix = "2026-03-29T17:00:00.000Z";
  const lateDelivery = await delivery(a.tenantId, a.jobId, before, "DN-1"), nextDelivery = await delivery(a.tenantId, a.jobId, atSix, "DN-2");
  await delivery(a.tenantId, a.jobId, before, "DN-1", true); // a held duplicate is not another delivery
  const latePhoto = await photo(a.tenantId, a.jobId, a.scopeItemId, before), nextPhoto = await photo(a.tenantId, a.jobId, a.scopeItemId, atSix);
  const variationId = randomUUID(), scopeItemId = randomUUID();
  await withTenant(f.runtime, a.context, db => insertVariationProposal(db, a.tenantId, { version: "variation-proposal.v1", id: variationId, jobId: a.jobId, scopeItemId, existingScopeItemId: null, lineageParentScopeItemId: null, captureKind: "text", captureText: "Fictional new socket", description: "Fictional new socket", suggestion: null }));
  await workTenant(f.admin, a.tenantId, db => db.query("INSERT INTO app.scope_progress(tenant_id,job_id,scope_item_id,stage,updated_at) VALUES($1,$2,$3,'complete',$4)", [a.tenantId, a.jobId, scopeItemId, before]));
  const closed = await repository.sources(a.context, a.jobId, day), following = await repository.sources(a.context, a.jobId, next);
  expect(closed.deliveries).toEqual([{ kind: "delivery_document", sourceId: lateDelivery, label: "fictional-merchant DN-1", at: before }]);
  expect(following.deliveries.map(d => d.sourceId)).toEqual([nextDelivery]);
  expect(closed.photos.map(p => p.evidenceId)).toEqual([latePhoto]);
  expect(following.photos.map(p => p.evidenceId)).toEqual([nextPhoto]);
  expect(closed.workDone).toEqual([{ scopeItemId, stage: "complete", description: "Fictional new socket", at: before }]);
  expect(following.workDone).toEqual([]);
});
