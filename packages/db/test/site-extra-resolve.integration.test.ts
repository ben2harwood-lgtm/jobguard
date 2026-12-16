// E-a (Enterprise R1 E1–E3 plan G2): the phone resolves its own logged note to the extra and its scope item.
// Real PostgreSQL. Made-up data only.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SiteExtraError } from "@jobguard/core";
import { SiteExtraRepository } from "../src/index.js";
import { RequestBindingRefusedError } from "../src/request-binding-error.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { cluster, siteFixture, input, command, type SiteFixture } from "./site-extra-fixtures.js";
import type { Cluster } from "./extra-fixtures.js";
import type { AuthenticatedMembership } from "../src/index.js";

let c: Cluster, repo: SiteExtraRepository;
beforeAll(async () => { c = await cluster(); repo = new SiteExtraRepository(c.runtime); }, 60_000);
afterAll(async () => { await c?.close(); });

async function log(f: SiteFixture, member: AuthenticatedMembership) {
  const raw = input(f);
  const { variationId } = await repo.logSiteExtra(await testActorContext(c.admin, f.ctx, member), member, raw);
  return { commandId: raw.commandId, variationId };
}
async function resolve(f: SiteFixture, member: AuthenticatedMembership, jobId: string, commandId: string) {
  return repo.resolveByCommand(await testActorContext(c.admin, f.ctx, member), member, jobId, commandId);
}
async function notFound(f: SiteFixture, member: AuthenticatedMembership, jobId: string, commandId: string, why: string) {
  const error = await resolve(f, member, jobId, commandId).then(() => { throw new Error(`unexpected success: ${why}`); }, e => e as SiteExtraError);
  expect(error, why).toBeInstanceOf(SiteExtraError);
  expect(error.code, why).toBe("NOT_FOUND");
  return error;
}

describe("E-a resolve a logged site extra by its command id", () => {
  for (const role of ["operative", "supervisor"] as const) it(`a ${role} resolves its own note to the variation and its scope item`, async () => {
    const f = await siteFixture(c), a = f.members[role].member, logged = await log(f, a);
    const expected = (await c.admin.query("SELECT id,scope_item_id FROM app.variation WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, logged.variationId])).rows[0]!;
    await expect(resolve(f, a, f.jobId, logged.commandId)).resolves.toEqual({ extraId: expected.id, scopeItemId: expected.scope_item_id });
    // Upper-case ids resolve to the same row (uuid comparison).
    await expect(resolve(f, a, f.jobId, logged.commandId.toUpperCase())).resolves.toEqual({ extraId: expected.id, scopeItemId: expected.scope_item_id });
  });

  it("every other case is the same NOT_FOUND and changes nothing", async () => {
    const f = await siteFixture(c), b = await siteFixture(c);
    const operative = f.members.operative.member, supervisor = f.members.supervisor.member;
    const mine = await log(f, operative), theirs = await log(f, supervisor), foreign = await log(b, b.members.operative.member);
    const before = (await c.admin.query("SELECT (SELECT count(*) FROM app.audit_event WHERE tenant_id=$1)::int audit,(SELECT count(*) FROM app.variation WHERE tenant_id=$1)::int variations", [f.p.tenantId])).rows[0];
    const errors = [
      await notFound(f, operative, f.jobId, randomUUID(), "unknown command"),
      await notFound(f, operative, f.jobId, theirs.commandId, "another member's command on the same job"),
      await notFound(f, operative, f.otherJob, mine.commandId, "own command named under another job"),
      await notFound(f, operative, b.jobId, foreign.commandId, "another company's job and command"),
      await notFound(f, b.members.operative.member, f.jobId, mine.commandId, "a member of another company"),
      await notFound(f, f.otherSupervisor.member, f.jobId, mine.commandId, "a supervisor of another team"),
      await notFound(f, f.members.owner.member, f.jobId, mine.commandId, "a role that cannot log extras"),
    ];
    for (const error of errors) expect(error).toEqual(errors[0]);
    expect((await c.admin.query("SELECT (SELECT count(*) FROM app.audit_event WHERE tenant_id=$1)::int audit,(SELECT count(*) FROM app.variation WHERE tenant_id=$1)::int variations", [f.p.tenantId])).rows[0]).toEqual(before);
  });

  it("losing cover after logging turns the answer into NOT_FOUND", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    await expect(resolve(f, operative, f.jobId, mine.commandId)).resolves.toMatchObject({ extraId: mine.variationId });
    await command(c, f, { kind: "team.move", membershipId: operative.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
    await notFound(f, operative, f.jobId, mine.commandId, "moved to another team");
  });

  for (const loss of ["revoked", "expired"] as const) it(`a ${loss} member gets the same NOT_FOUND`, async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    const reference = await notFound(f, operative, f.jobId, randomUUID(), "unknown command");
    if (loss === "revoked") await command(c, f, { kind: "membership.revoke", membershipId: operative.membershipId });
    else await c.admin.query("UPDATE app.membership SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, operative.membershipId]);
    const error = await repo.resolveByCommand(await testActorContext(c.admin, f.ctx, operative).catch(() => f.ctx), operative, f.jobId, mine.commandId)
      .then(() => { throw new Error(`unexpected success: ${loss}`); }, e => e as SiteExtraError);
    expect(error).toEqual(reference);
  });

  it("a request-binding refusal (removed member, live session) is NOT_FOUND, not a retryable error", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    const spy = vi.spyOn(repo as unknown as { authorityIn: (...args: unknown[]) => unknown }, "authorityIn").mockRejectedValueOnce(new RequestBindingRefusedError());
    try { await notFound(f, operative, f.jobId, mine.commandId, "binding refused"); } finally { spy.mockRestore(); }
  });

  it("a guarded routine's raw 42501 REQUEST_BINDING_REFUSED is the same NOT_FOUND (#1284 LATER)", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    const raw = Object.assign(new Error("REQUEST_BINDING_REFUSED"), { code: "42501" });
    const spy = vi.spyOn(repo as unknown as { authorityIn: (...args: unknown[]) => unknown }, "authorityIn").mockRejectedValueOnce(raw);
    try { await notFound(f, operative, f.jobId, mine.commandId, "raw binding refusal"); } finally { spy.mockRestore(); }
  });

  it("the authority answer and the origin read take one connection and one transaction (#1284 LATER)", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    const connect = vi.spyOn(c.runtime, "connect");
    try {
      await expect(resolve(f, operative, f.jobId, mine.commandId)).resolves.toMatchObject({ extraId: mine.variationId });
      expect(connect).toHaveBeenCalledTimes(1);
    } finally { connect.mockRestore(); }
  });

  it("malformed ids are NOT_FOUND, never a database error", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    await notFound(f, operative, "not-a-uuid", mine.commandId, "malformed job id");
    await notFound(f, operative, f.jobId, "not-a-uuid", "malformed command id");
  });

  it("a job no longer live still resolves the member's own note", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, mine = await log(f, operative);
    await c.admin.query("UPDATE app.job SET status='invoiced' WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, f.jobId]);
    await expect(resolve(f, operative, f.jobId, mine.commandId)).resolves.toMatchObject({ extraId: mine.variationId });
  });
});
