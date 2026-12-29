import { testActorContext } from "./tenant-context-test-utils.js";
// C4c (plan #1290): the generated practice photo for any synthetic company, gated by contractor_job_allowed(member,'extra.log',job).
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EvidenceService, SiteExtraRepository, SitePracticePhotoError, SITE_PRACTICE_PHOTO_HOURLY_LIMIT, attachSitePracticePhoto, type AuthenticatedMembership } from "../src/index.js";
import { cluster, siteFixture, command, cancel, v3, shownFor, evidenceCounts, type Cluster, type SiteFixture } from "./site-extra-evidence-fixtures.js";
let c: Cluster, repo: SiteExtraRepository;
beforeAll(async () => { c = await cluster(); repo = new SiteExtraRepository(c.runtime); }, 90_000);
afterAll(async () => { await c?.close(); });
afterEach(() => { vi.restoreAllMocks(); });
const errorOf = (work: Promise<unknown>) => work.then(() => { throw new Error("unexpected success"); }, e => e as Error);
const attach = async (f: SiteFixture, member: AuthenticatedMembership, jobId: string) =>
 attachSitePracticePhoto(c.runtime, await testActorContext(c.admin, f.ctx, member), member.membershipId, jobId);
async function refusedWithoutWrites(f: SiteFixture, member: AuthenticatedMembership, jobId: string) {
 const before = await evidenceCounts(c, f), error = await errorOf(attach(f, member, jobId));
 expect(error).toBeInstanceOf(SitePracticePhotoError);
 expect((error as SitePracticePhotoError).code).toBe("NOT_FOUND");
 expect(await evidenceCounts(c, f)).toEqual(before);
}

describe("C4c site practice photo", () => {
 it("[C4c-1] an assigned operative attaches the practice photo and logs an extra with it", async () => {
  const f = await siteFixture(c), member = f.members.operative.member;
  const before = await evidenceCounts(c, f), photo = await attach(f, member, f.jobId);
  expect(photo).toEqual({ photoEvidenceId: expect.any(String), photoSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const after = await evidenceCounts(c, f);
  expect(after.evidence_upload).toBe(before.evidence_upload + 1);
  expect(after.evidence_object).toBe(before.evidence_object + 1);
  const row = (await c.admin.query("SELECT job_id,evidence_type,sha256,content_type FROM app.evidence_object WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, photo.photoEvidenceId])).rows[0];
  expect(row).toEqual({ job_id: f.jobId, evidence_type: "site_photo", sha256: photo.photoSha256, content_type: "image/png" });
  const logged = await repo.logSiteExtra(await testActorContext(c.admin, f.ctx, member), member, v3(f, { photoEvidenceId: photo.photoEvidenceId, shownContentSha256: shownFor(f, photo.photoSha256) }));
  expect(logged).toMatchObject({ variationId: expect.any(String), evidence: { photoEvidenceId: photo.photoEvidenceId, contentSha256: shownFor(f, photo.photoSha256) } });
 }, 120_000);

 it("[C4c-2] another company's job, an unknown job and an unassigned operative get NOT_FOUND with no evidence row", async () => {
  const f = await siteFixture(c), other = await siteFixture(c);
  await refusedWithoutWrites(f, f.members.operative.member, other.jobId);
  await refusedWithoutWrites(f, f.members.operative.member, randomUUID());
  await refusedWithoutWrites(f, f.unassigned.member, f.jobId);
  await refusedWithoutWrites(f, f.otherSupervisor.member, f.jobId);
 }, 180_000);

 it("[C4c-3] an operative moved off the job's team loses the photo with no evidence row", async () => {
  const f = await siteFixture(c), member = f.members.operative.member;
  await attach(f, member, f.jobId);
  await command(c, f, { kind: "team.move", membershipId: member.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
  await refusedWithoutWrites(f, member, f.jobId);
 }, 120_000);
 it("[C4c-4] cover lost after the pre-check: the begin transaction's gate refuses and writes no upload", async () => {
  const f = await siteFixture(c), member = f.members.operative.member, real = EvidenceService.prototype.beginUpload;
  vi.spyOn(EvidenceService.prototype, "beginUpload").mockImplementation(async function (this: EvidenceService, ...args: Parameters<EvidenceService["beginUpload"]>) {
   await command(c, f, { kind: "team.move", membershipId: member.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
   return real.apply(this, args);
  });
  const before = await evidenceCounts(c, f), error = await errorOf(attach(f, member, f.jobId));
  expect((error as SitePracticePhotoError).code).toBe("NOT_FOUND");
  // The team.move itself writes a command receipt; the photo writes nothing.
  const after = await evidenceCounts(c, f);
  expect([after.evidence_upload, after.evidence_object]).toEqual([before.evidence_upload, before.evidence_object]);
 }, 120_000);

 it("[C4c-5] cover lost between begin and finalize: the finalize gate refuses and no evidence object is written", async () => {
  const f = await siteFixture(c), member = f.members.operative.member, real = EvidenceService.prototype.finalize;
  vi.spyOn(EvidenceService.prototype, "finalize").mockImplementation(async function (this: EvidenceService, ...args: Parameters<EvidenceService["finalize"]>) {
   await command(c, f, { kind: "team.move", membershipId: member.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
   return real.apply(this, args);
  });
  const before = await evidenceCounts(c, f), error = await errorOf(attach(f, member, f.jobId));
  expect(error).toBeInstanceOf(SitePracticePhotoError);
  expect((await evidenceCounts(c, f)).evidence_object).toBe(before.evidence_object);
  // #1303 LATER: the begun upload is rejected, never left quarantined.
  const left = (await c.admin.query("SELECT state,rejection_code FROM app.evidence_upload WHERE tenant_id=$1 AND job_id=$2 ORDER BY created_at DESC LIMIT 1", [f.p.tenantId, f.jobId])).rows[0];
  expect(left).toEqual({ state: "rejected", rejection_code: "cover_lost" });
 }, 120_000);
 it("[C4c-6] a cancelled work order refuses the photo like logging does, even for a covering supervisor (#1303 Neon LATER)", async () => {
  const f = await siteFixture(c), supervisor = f.members.supervisor.member;
  await expect(attach(f, supervisor, f.jobId)).resolves.toMatchObject({ photoEvidenceId: expect.any(String) });
  await cancel(c, f);
  await refusedWithoutWrites(f, supervisor, f.jobId);
  await refusedWithoutWrites(f, f.members.operative.member, f.jobId);
 }, 120_000);
 it("[C4c-7] the hourly cap refuses one photo past the limit with PHOTO_LIMIT and writes nothing (#1303 LATER)", async () => {
  const f = await siteFixture(c), member = f.members.operative.member;
  await attach(f, member, f.jobId);
  // Age nothing: fill the window to the cap with the first upload's row as the template (made-up rows, admin connection).
  const first = (await c.admin.query("SELECT u.* FROM app.evidence_upload u WHERE u.tenant_id=$1 AND u.job_id=$2 LIMIT 1", [f.p.tenantId, f.jobId])).rows[0];
  for (let n = 1; n < SITE_PRACTICE_PHOTO_HOURLY_LIMIT; n++) {
   const id = randomUUID(), key = `${first.object_key}-cap-${n}`;
   await c.admin.query(`INSERT INTO app.evidence_upload(id,tenant_id,job_id,scope_item_id,object_key,expected_sha256,expected_content_type,maximum_bytes,retention_class,state,expires_at)
     VALUES($1,$2,$3,NULL,$4,$5,'image/png',10000,'standard_evidence','pending',clock_timestamp()+interval '1 hour')`, [id, f.p.tenantId, f.jobId, key, first.expected_sha256]);
   await c.admin.query(`INSERT INTO app.synthetic_evidence_original(tenant_id,job_id,upload_id,scope_item_id,object_key,object_version_id,environment,content_type,bytes)
     VALUES($1,$2,$3,NULL,$4,'v1','synthetic_demo','image/png','\\x00'::bytea)`, [f.p.tenantId, f.jobId, id, key]);
  }
  const before = await evidenceCounts(c, f), error = await errorOf(attach(f, member, f.jobId));
  expect(error).toBeInstanceOf(SitePracticePhotoError);
  expect((error as SitePracticePhotoError).code).toBe("PHOTO_LIMIT");
  expect(await evidenceCounts(c, f)).toEqual(before);
  // Once those uploads are older than an hour the window is free again.
  await c.admin.query("UPDATE app.evidence_upload SET created_at=created_at-interval '2 hours' WHERE tenant_id=$1 AND job_id=$2", [f.p.tenantId, f.jobId]);
  await expect(attach(f, member, f.jobId)).resolves.toMatchObject({ photoEvidenceId: expect.any(String) });
 }, 180_000);
});
