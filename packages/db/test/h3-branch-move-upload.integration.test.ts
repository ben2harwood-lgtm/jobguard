// H3-7.3 (Enterprise R1 acceptance, family 7, H1 step 12): Priya, a team-scoped supervisor, begins a phone upload on her
// branch's job, then moves branch before it finishes. The move is the owner's grant.revoke of her team grant plus grant.create
// on the other branch's team (as in H3-7.2). Enforcement point: the resumable evidence path re-checks her cover to log extras
// on the job on every step (E-b, plan #1271 G3), so the upload cannot finalize after the move and nothing is stored.
// Real PostgreSQL. Made-up data only.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ResumableEvidenceService, SiteExtraRepository } from "../src/index.js";
import { practicePng } from "../src/practice-photo.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { cluster, command, siteFixture, input } from "./site-extra-fixtures.js";
import type { Cluster } from "./extra-fixtures.js";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const refused = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code ?? e.message ?? "error");
let c: Cluster;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); }, 60_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

describe("H3-7.3 a supervisor's branch move stops her phone upload from finalizing", () => {
  it("begins and sends half the bytes before the move; status, append and finalize answer NOT_FOUND after it and nothing is stored", async () => {
    const f = await siteFixture(c), priya = f.members.supervisor, member = priya.member;
    const ctx = () => testActorContext(c.admin, f.ctx, member), actor = { membershipId: member.membershipId, identityUserId: member.identityUserId };
    // Before the move: Priya logs an extra on her branch's job and binds a photo upload to its scope item.
    const repo = new SiteExtraRepository(c.runtime), note = input(f);
    await repo.logSiteExtra(await ctx(), member, note);
    const resolved = await repo.resolveByCommand(await ctx(), member, f.jobId, note.commandId);
    const bytes = practicePng().bytes, uploadId = randomUUID(), service = new ResumableEvidenceService(c.runtime, true);
    const access = { version: "resumable-evidence.v1" as const, uploadId, jobId: f.jobId, actorMembershipId: member.membershipId };
    const { upload } = await service.begin(await ctx(), actor, { version: access.version, id: uploadId, jobId: f.jobId, actorMembershipId: member.membershipId,
      scopeItemId: resolved.scopeItemId, expectedSha256: sha(bytes), contentType: "image/png", maximumBytes: bytes.length,
      deviceCapturedAt: new Date("2099-01-01T00:00:00Z"), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) });
    expect(upload.scopeItemId).toBe(resolved.scopeItemId);
    const cut = Math.floor(bytes.length / 2);
    await service.append(await ctx(), actor, { ...access, offset: 0, bytes: bytes.subarray(0, cut) });
    expect((await service.status(await ctx(), actor, access)).nextOffset).toBe(cut);

    // The move: her team grant on this branch is revoked and she is granted supervisor on the other branch's team.
    await command(c, f, { kind: "grant.revoke", grantId: priya.grant });
    await command(c, f, { kind: "grant.create", membershipId: member.membershipId, role: "supervisor", scope: { kind: "team", id: f.otherDemo.teamId }, contractId: null });
    // She is still a member of the company; only her cover on this job changed.
    expect((await c.admin.query("SELECT revoked_at FROM app.membership WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, member.membershipId])).rows[0]).toEqual({ revoked_at: null });

    // After the move, every step of the upload gets the same answer as an upload that does not exist.
    const absent = { ...access, uploadId: randomUUID() };
    expect(await refused(service.status(await ctx(), actor, absent))).toBe("NOT_FOUND");
    expect(await refused(service.status(await ctx(), actor, access))).toBe("NOT_FOUND");
    expect(await refused(service.append(await ctx(), actor, { ...access, offset: cut, bytes: bytes.subarray(cut) }))).toBe("NOT_FOUND");
    expect(await refused(service.finalize(await ctx(), actor, { ...access, commandId: randomUUID(), evidenceType: "site_photo" }))).toBe("NOT_FOUND");
    // Nothing reached the job: no stored original, the upload is not verified, and no bytes past the move were kept.
    expect((await c.admin.query("SELECT count(*)::int n FROM app.evidence_object WHERE tenant_id=$1 AND job_id=$2", [f.p.tenantId, f.jobId])).rows[0]!.n).toBe(0);
    const row = (await c.admin.query("SELECT state FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, uploadId])).rows[0]!;
    expect(row.state).not.toBe("verified");
    expect((await c.admin.query("SELECT coalesce(sum(length(bytes)),0)::int n FROM app.synthetic_evidence_chunk WHERE tenant_id=$1 AND upload_id=$2", [f.p.tenantId, uploadId])).rows[0]!.n).toBe(cut);
  }, 180_000);
});
