// H3-8.1 (Enterprise R1 acceptance, family 8, H1 step 2): Sam's note and three uploads, queued offline, resume after a
// dropped connection on the merged phone path's server side (E-a log + resolve by command, E-b resumable evidence), and
// every verified upload is bound to the extra's scope item. Real PostgreSQL. Made-up data only. The phone's own queue and
// restarts are proved in apps/mobile/src/composition-restart.test.ts (E-c); this is the database half of the same journey.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ResumableEvidenceService, SiteExtraRepository, type AuthenticatedMembership } from "../src/index.js";
import { practicePng } from "../src/practice-photo.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { cluster, siteFixture, input, type SiteFixture } from "./site-extra-fixtures.js";
import type { Cluster } from "./extra-fixtures.js";

// Minimal synthetic PCM WAV, as in native-capture-cover.integration.test.ts.
const wav = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
let c: Cluster;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); }, 60_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

type Capture = { bytes: Uint8Array; contentType: "image/png" | "audio/wav"; evidenceType: string };

async function journey(f: SiteFixture, member: AuthenticatedMembership) {
  const ctx = await testActorContext(c.admin, f.ctx, member), repo = new SiteExtraRepository(c.runtime), note = input(f);
  // The note was queued offline; the first send's answer is lost with the signal, so the phone sends the same command again.
  const first = await repo.logSiteExtra(ctx, member, note);
  const again = await repo.logSiteExtra(await testActorContext(c.admin, f.ctx, member), member, note);
  expect(again.variationId).toBe(first.variationId);
  // On reconnect the phone asks which extra and scope item its own command created (E-a), and binds the captures to it.
  const resolved = await repo.resolveByCommand(await testActorContext(c.admin, f.ctx, member), member, f.jobId, note.commandId);
  expect(resolved.extraId).toBe(first.variationId);
  return { ctx, resolved, commandId: note.commandId, actor: { membershipId: member.membershipId, identityUserId: member.identityUserId } };
}

describe("H3-8.1 interrupted offline capture and uploads", () => {
  it("a note and three uploads resume after a dropped connection; each verified upload is bound to the extra's scope item", async () => {
    const f = await siteFixture(c), sam = f.members.operative.member, j = await journey(f, sam);
    const captures: Capture[] = [
      { bytes: practicePng().bytes, contentType: "image/png", evidenceType: "site_photo" },
      { bytes: practicePng().bytes, contentType: "image/png", evidenceType: "site_photo" },
      { bytes: new Uint8Array(wav), contentType: "audio/wav", evidenceType: "site_voice" },
    ];
    const service = new ResumableEvidenceService(c.runtime, true), finished: Array<Record<string, unknown>> = [];
    for (const capture of captures) {
      const uploadId = randomUUID(), access = { version: "resumable-evidence.v1" as const, uploadId, jobId: f.jobId, actorMembershipId: sam.membershipId };
      const begin = { version: access.version, id: uploadId, jobId: f.jobId, actorMembershipId: sam.membershipId, scopeItemId: j.resolved.scopeItemId,
        expectedSha256: sha(capture.bytes), contentType: capture.contentType, maximumBytes: capture.bytes.length, deviceCapturedAt: new Date("2099-01-01T00:00:00Z"),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) };
      const { upload } = await service.begin(j.ctx, j.actor, begin);
      expect(upload.scopeItemId).toBe(j.resolved.scopeItemId);
      // A repeated begin after the lost answer is the same upload, never a second one.
      expect((await service.begin(await testActorContext(c.admin, f.ctx, sam), j.actor, begin)).upload.scopeItemId).toBe(j.resolved.scopeItemId);
      const cut = Math.floor(capture.bytes.length / 2);
      await service.append(j.ctx, j.actor, { ...access, offset: 0, bytes: capture.bytes.subarray(0, cut) });
      // The signal drops mid-upload. After reconnecting, the phone asks the server where to carry on and sends only the rest.
      const fresh = await testActorContext(c.admin, f.ctx, sam);
      expect((await service.status(fresh, j.actor, access)).nextOffset).toBe(cut);
      await service.append(fresh, j.actor, { ...access, offset: cut, bytes: capture.bytes.subarray(cut) });
      const row = await service.finalize(fresh, j.actor, { ...access, commandId: randomUUID(), evidenceType: capture.evidenceType });
      finished.push(row);
    }
    expect(finished.map(row => ({ scope: row.scope_item_id, job: row.job_id, sha: String(row.sha256).trim(), bytes: Number(row.byte_length) })))
      .toEqual(captures.map(capture => ({ scope: j.resolved.scopeItemId, job: f.jobId, sha: sha(capture.bytes), bytes: capture.bytes.length })));
    // One extra and its one scope item; every stored original on the job is one of these three, bound to that scope item.
    const stored = (await c.admin.query("SELECT scope_item_id,count(*)::int n FROM app.evidence_object WHERE tenant_id=$1 AND job_id=$2 AND kind='original' GROUP BY scope_item_id", [f.p.tenantId, f.jobId])).rows;
    expect(stored).toEqual([{ scope_item_id: j.resolved.scopeItemId, n: 3 }]);
    // The repeated note created one extra, not two.
    expect((await c.admin.query("SELECT count(*)::int n FROM app.extra_origin WHERE tenant_id=$1 AND job_id=$2 AND command_id=$3", [f.p.tenantId, f.jobId, j.commandId])).rows[0]!.n).toBe(1);
  }, 180_000);

  it("another member cannot learn the extra's scope item from Sam's command, so cannot bind a capture to it that way", async () => {
    const f = await siteFixture(c), sam = f.members.operative.member, j = await journey(f, sam);
    const other = f.members.supervisor.member;
    await expect(new SiteExtraRepository(c.runtime).resolveByCommand(await testActorContext(c.admin, f.ctx, other), other, f.jobId, j.commandId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 120_000);
});
