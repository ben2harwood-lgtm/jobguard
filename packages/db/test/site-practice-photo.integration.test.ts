import { testActorContext } from "./tenant-context-test-utils.js";
// C4c (plan #1290): the generated practice photo for any synthetic company, gated by contractor_job_allowed(member,'extra.log',job).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiteExtraRepository, SitePracticePhotoError, attachSitePracticePhoto, type AuthenticatedMembership } from "../src/index.js";
import { cluster, siteFixture, command, v3, shownFor, evidenceCounts, type Cluster, type SiteFixture } from "./site-extra-evidence-fixtures.js";
let c: Cluster, repo: SiteExtraRepository;
beforeAll(async () => { c = await cluster(); repo = new SiteExtraRepository(c.runtime); }, 90_000);
afterAll(async () => { await c?.close(); });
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
});
