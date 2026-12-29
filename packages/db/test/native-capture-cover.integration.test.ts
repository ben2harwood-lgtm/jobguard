// E-b (Enterprise R1 E1–E3 plan #1271 G3): resumable evidence on a contractor job re-checks the caller's cover to log extras
// on every action, so a grant lost mid-upload stops the next step. Real PostgreSQL. Made-up data only.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyMigration, startBeforeMigration } from "./contractor-practice-session-fixtures.js";
import { fixture } from "./extra-fixtures.js";
import { EvidenceService, generatePracticePng, ResumableEvidenceService, SiteExtraRepository, withTenant, type AuthenticatedMembership } from "../src/index.js";
import * as audit from "../src/audit.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { cluster, siteFixture, input, command, type SiteFixture } from "./site-extra-fixtures.js";
import type { Cluster } from "./extra-fixtures.js";

// Minimal synthetic PCM WAV, as in native-server-chaos.integration.test.ts.
const bytes = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");
const sha = createHash("sha256").update(bytes).digest("hex");
let c: Cluster;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); }, 60_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

async function start(f: SiteFixture, member: AuthenticatedMembership) {
  const ctx = await testActorContext(c.admin, f.ctx, member), raw = input(f);
  const { variationId } = await new SiteExtraRepository(c.runtime).logSiteExtra(ctx, member, raw);
  const scopeItemId = (await c.admin.query("SELECT scope_item_id FROM app.variation WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, variationId])).rows[0]!.scope_item_id as string;
  const service = new ResumableEvidenceService(c.runtime, true), uploadId = randomUUID();
  const actor = { membershipId: member.membershipId, identityUserId: member.identityUserId };
  const access = { version: "resumable-evidence.v1" as const, uploadId, jobId: f.jobId, actorMembershipId: member.membershipId };
  const begin = { version: access.version, id: uploadId, jobId: f.jobId, actorMembershipId: member.membershipId, scopeItemId,
    expectedSha256: sha, contentType: "audio/wav", maximumBytes: bytes.length, deviceCapturedAt: new Date("2099-01-01T00:00:00Z"),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) };
  return { ctx, service, actor, access, begin, scopeItemId };
}

describe("E-b resumable evidence re-checks contractor job cover on every action", () => {
  it("an operative with cover finishes an interrupted upload bound to its extra's scope item, with a matching checksum", async () => {
    const f = await siteFixture(c), s = await start(f, f.members.operative.member);
    const { upload } = await s.service.begin(s.ctx, s.actor, s.begin);
    expect(upload.scopeItemId).toBe(s.scopeItemId);
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 0, bytes: new Uint8Array(bytes.subarray(0, 10)) });
    expect((await s.service.status(s.ctx, s.actor, s.access)).nextOffset).toBe(10); // resumes from the server's offset
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 10, bytes: new Uint8Array(bytes.subarray(10)) });
    const row = await s.service.finalize(s.ctx, s.actor, { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" });
    expect({ scope: row.scope_item_id, sha: String(row.sha256).trim(), bytes: Number(row.byte_length) }).toEqual({ scope: s.scopeItemId, sha, bytes: bytes.length });
  });

  it("keeps an upload with its starter across restarts and audits each command only once", async () => {
    const f = await siteFixture(c), s = await start(f, f.members.operative.member);
    const supervisor = f.members.supervisor.member;
    const ctx = await testActorContext(c.admin, f.ctx, supervisor);
    const actor = { membershipId: supervisor.membershipId, identityUserId: supervisor.identityUserId };
    const access = { ...s.access, actorMembershipId: actor.membershipId };
    const events = async () => (await c.admin.query(
      "SELECT event_type,actor_ref FROM app.audit_event WHERE tenant_id=$1 AND subject_ref=$2 ORDER BY sequence",
      [f.p.tenantId, s.access.uploadId])).rows;
    const begin = await s.service.begin(s.ctx, s.actor, s.begin);
    const service = new ResumableEvidenceService(c.runtime, true);
    expect(await service.begin(s.ctx, s.actor, s.begin)).toEqual(begin);
    expect((await c.admin.query("SELECT starter_membership_id FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2",
      [f.p.tenantId, s.access.uploadId])).rows).toEqual([{ starter_membership_id: s.actor.membershipId }]);
    await expect(service.begin(ctx, actor, { ...s.begin, actorMembershipId: actor.membershipId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.status(ctx, actor, access)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.status(ctx, s.actor, s.access)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.append(ctx, actor, { ...access, offset: 0, bytes })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const part = { ...s.access, offset: 0, bytes };
    const append = audit.appendAuditBatch;
    const failure = vi.spyOn(audit, "appendAuditBatch").mockImplementationOnce(async (db, batch) => {
      await append(db, batch);
      throw new Error("forced rollback");
    });
    try {
      await expect(service.append(s.ctx, s.actor, part)).rejects.toThrow("forced rollback");
    } finally { failure.mockRestore(); }
    expect((await service.status(s.ctx, s.actor, s.access)).nextOffset).toBe(0);
    expect(await events()).toHaveLength(1);
    for (let i = 0; i < 2; i++) expect(await service.append(s.ctx, s.actor, part)).toEqual({ nextOffset: bytes.length });
    await withTenant(c.runtime, ctx, async db => {
      expect((await db.$client.query("SELECT byte_offset FROM app.synthetic_evidence_chunk WHERE tenant_id=$1 AND upload_id=$2",
        [f.p.tenantId, s.access.uploadId])).rows).toEqual([]);
    });
    await expect(withTenant(c.runtime, ctx, db => db.$client.query(
      "INSERT INTO app.synthetic_evidence_chunk(tenant_id,upload_id,byte_offset,bytes) VALUES($1,$2,$3,$4)",
      [f.p.tenantId, s.access.uploadId, bytes.length, Buffer.from([1])]))).rejects.toMatchObject({ code: "42501" });
    const finish = { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" };
    const other = { ...finish, actorMembershipId: actor.membershipId };
    await expect(service.finalize(ctx, actor, other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.storageForProof(ctx, actor, access).readExactVersion(begin.upload.objectKey, `synthetic-${sha}`))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const result = await service.finalize(s.ctx, s.actor, finish);
    expect(await service.finalize(s.ctx, s.actor, finish)).toEqual(result);
    await expect(service.finalize(ctx, actor, other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await events()).toEqual(["evidence.upload_started", "evidence.chunk_appended", "evidence.upload_finalized"]
      .map(event_type => ({ event_type, actor_ref: `membership:${s.actor.membershipId}` })));
  });

  it("after the operative moves to another team, status, append and finalize are each NOT_FOUND and nothing is finalized", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, s = await start(f, operative);
    await s.service.begin(s.ctx, s.actor, s.begin);
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 0, bytes: new Uint8Array(bytes.subarray(0, 10)) });
    await command(c, f, { kind: "team.move", membershipId: operative.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
    await expect(s.service.status(s.ctx, s.actor, s.access)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.service.append(s.ctx, s.actor, { ...s.access, offset: 10, bytes: new Uint8Array(bytes.subarray(10)) })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.service.finalize(s.ctx, s.actor, { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await c.admin.query("SELECT count(*)::int n FROM app.evidence_object WHERE tenant_id=$1 AND job_id=$2", [f.p.tenantId, f.jobId])).rows[0]!.n).toBe(0);
  });

  it("H3-7.1: another member's finance grant revoked mid-upload leaves the operative's queued upload valid, and it finalizes", async () => {
    const f = await siteFixture(c), s = await start(f, f.members.operative.member), finance = f.members.finance;
    await s.service.begin(s.ctx, s.actor, s.begin);
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 0, bytes: new Uint8Array(bytes.subarray(0, 10)) });
    await command(c, f, { kind: "grant.revoke", grantId: finance.grant });
    expect((await c.admin.query("SELECT count(*)::int n FROM app.role_grant_revocation WHERE tenant_id=$1 AND grant_id=$2", [f.p.tenantId, finance.grant])).rows[0]!.n).toBe(1);
    expect((await s.service.status(s.ctx, s.actor, s.access)).nextOffset).toBe(10);
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 10, bytes: new Uint8Array(bytes.subarray(10)) });
    const row = await s.service.finalize(s.ctx, s.actor, { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" });
    expect({ scope: row.scope_item_id, sha: String(row.sha256).trim() }).toEqual({ scope: s.scopeItemId, sha });
  });

  it("a member without cover (another team's supervisor, a role that cannot log extras) cannot begin", async () => {
    const f = await siteFixture(c), s = await start(f, f.members.operative.member);
    for (const member of [f.otherSupervisor.member, f.members.finance.member]) {
      const ctx = await testActorContext(c.admin, f.ctx, member), actor = { membershipId: member.membershipId, identityUserId: member.identityUserId };
      await expect(s.service.begin(ctx, actor, { ...s.begin, id: randomUUID(), actorMembershipId: member.membershipId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });

  it("cover lost between preparing finalize and reading the bytes refuses without rejecting the upload; only the starter can retry after cover returns", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, s = await start(f, operative);
    await s.service.begin(s.ctx, s.actor, s.begin);
    await s.service.append(s.ctx, s.actor, { ...s.access, offset: 0, bytes: new Uint8Array(bytes) });
    // Move the operative at the moment the finaliser reads the bytes (after its prepare step has passed).
    const original = (ResumableEvidenceService.prototype as unknown as { storage: (...a: unknown[]) => { readExactVersion: (...a: unknown[]) => Promise<unknown> } }).storage;
    const spy = vi.spyOn(ResumableEvidenceService.prototype as never, "storage").mockImplementation(function (this: unknown, ...args: unknown[]) {
      const store = original.apply(this, args);
      return { ...store, readExactVersion: async (...read: unknown[]) => {
        await command(c, f, { kind: "team.move", membershipId: operative.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
        return store.readExactVersion(...read);
      } };
    } as never);
    await expect(s.service.finalize(s.ctx, s.actor, { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    spy.mockRestore();
    expect((await c.admin.query("SELECT state FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, s.access.uploadId])).rows[0]!.state).not.toBe("rejected");
    const supervisor = f.members.supervisor.member, sctx = await testActorContext(c.admin, f.ctx, supervisor);
    await expect(s.service.finalize(sctx, { membershipId: supervisor.membershipId, identityUserId: supervisor.identityUserId },
      { ...s.access, actorMembershipId: supervisor.membershipId, commandId: randomUUID(), evidenceType: "site_voice" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(withTenant(c.runtime, sctx, db => db.$client.query(
      "SELECT app.verify_evidence_upload($1,$2,$3,$4,$5)",
      [f.p.tenantId, s.access.uploadId, `synthetic-${sha}`, "audio/wav", bytes]))).rejects.toMatchObject({ code: "42501" });
    await command(c, f, { kind: "team.move", membershipId: operative.membershipId, fromTeamId: f.otherDemo.teamId, toTeamId: f.demo.teamId });
    const row = await s.service.finalize(s.ctx, s.actor, { ...s.access, commandId: randomUUID(), evidenceType: "site_voice" });
    expect(String(row.sha256).trim()).toBe(sha);
  });
});

it("0834 ends unfinished legacy transfers and preserves completed evidence and ordinary uploads", async () => {
  const migration = "0834_evidence_upload_actor.sql";
  const legacy = await startBeforeMigration(migration, "jobguard_synthetic_demo");
  try {
    const { ctx, p, jobId } = await fixture(legacy);
    const { tenantId, membershipId, identityUserId } = p;
    const png = generatePracticePng(), digest = createHash("sha256").update(png).digest("hex");
    const ordinary = new EvidenceService(legacy.runtime, {
      createUploadUrl: async () => "synthetic.invalid", createDownloadUrl: async () => "synthetic.invalid",
      deleteExactVersion: async () => undefined,
      readExactVersion: async (key, versionId) => ({ key, versionId, bytes: png, byteLength: png.length, contentType: "image/png" }),
    });
    const begin = async () => (await ordinary.beginUpload(ctx, { jobId, contentType: "image/png",
      expectedSha256: digest, maximumBytes: png.length, expiresAt: new Date(Date.now() + 3600000) })).id;
    const finish = (uploadId: string) => ordinary.finalize(ctx, { uploadId, objectVersionId: "v1", evidenceType: "site_photo" });
    const empty = await begin(), partial = await begin(), quarantined = await begin(), complete = await begin(), standard = await begin();
    await withTenant(legacy.runtime, ctx, async db => {
      for (const id of [partial, quarantined, complete]) {
        await db.$client.query("INSERT INTO app.synthetic_evidence_chunk(tenant_id,upload_id,byte_offset,bytes) VALUES($1,$2,0,$3)",
          [tenantId, id, id === partial ? png.subarray(0, 10) : png]);
      }
      await db.$client.query("UPDATE app.evidence_upload SET state='quarantined',object_version_id='v1' WHERE tenant_id=$1 AND id IN ($2,$3)",
        [tenantId, quarantined, standard]);
    });
    await finish(complete);
    const snapshot = async () => (await legacy.admin.query(`SELECT to_jsonb(u) - 'starter_membership_id' - 'is_resumable' AS upload,
      to_jsonb(e) AS evidence, c.bytes FROM app.evidence_upload u
      JOIN app.evidence_object e ON (e.tenant_id,e.upload_id)=(u.tenant_id,u.id)
      JOIN app.synthetic_evidence_chunk c ON (c.tenant_id,c.upload_id)=(u.tenant_id,u.id)
      WHERE u.tenant_id=$1 AND u.id=$2`, [tenantId, complete])).rows;
    const before = await snapshot();
    expect(before).toHaveLength(1);
    await applyMigration(legacy, migration);
    expect(await snapshot()).toEqual(before);
    const service = new ResumableEvidenceService(legacy.runtime, true), actor = { membershipId, identityUserId };
    for (const uploadId of [empty, partial, quarantined]) {
      const access = { version: "resumable-evidence.v1", uploadId, jobId, actorMembershipId: membershipId };
      expect((await legacy.admin.query("SELECT state,is_resumable,starter_membership_id FROM app.evidence_upload WHERE tenant_id=$1 AND id=$2",
        [tenantId, uploadId])).rows).toEqual([{ state: "rejected", is_resumable: true, starter_membership_id: null }]);
      await expect(service.append(ctx, actor, { ...access, offset: uploadId === partial ? 10 : 0, bytes: png.subarray(10) }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(service.finalize(ctx, actor, { ...access, commandId: randomUUID(), evidenceType: "site_photo" }))
        .rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(finish(uploadId)).rejects.toMatchObject({ code: "UPLOAD_NOT_FOUND" });
      await withTenant(legacy.runtime, ctx, async db => {
        expect((await db.$client.query("UPDATE app.evidence_upload SET state='pending' WHERE tenant_id=$1 AND id=$2",
          [tenantId, uploadId])).rowCount).toBe(0);
      });
      await expect(withTenant(legacy.runtime, ctx, db => db.$client.query(
        "SELECT app.verify_evidence_upload($1,$2,'v1','image/png',$3)", [tenantId, uploadId, png])))
        .rejects.toMatchObject({ code: "42501" });
    }
    expect((await finish(standard)).id).toBe(standard);
    expect(await snapshot()).toEqual(before);
  } finally { await legacy.close(); }
}, 180000);
