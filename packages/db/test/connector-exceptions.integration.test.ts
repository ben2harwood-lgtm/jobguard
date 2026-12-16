// EP-D6 (migration 0793, docs/contracts/connector-exceptions-v1.md; v2 read from 0795): the connector exceptions read and the finance-only
// acknowledgement, on real PostgreSQL. Made-up data only.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectorExceptionsRepository } from "../src/index.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { cluster, world, type World } from "./contractor-billing-fixtures.js";
import { invite } from "./site-extra-fixtures.js";

let c: Awaited<ReturnType<typeof cluster>>, repo: ConnectorExceptionsRepository;
beforeAll(async () => { c = await cluster(); repo = new ConnectorExceptionsRepository(c.runtime); }, 240_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

/** A practice session for any member, made the same way as the billing world's finance session. */
async function sessionFor(w: World, member: { membershipId: string; identityUserId: string }) {
  const session = randomUUID();
  await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [session, w.w.p.tenantId, member.membershipId, member.identityUserId, digestOf(session)]);
  return session;
}
async function binding(w: World) {
  const id = randomUUID(), namespace = `fixture:d6_${randomUUID().replaceAll("-", "")}`;
  await c.admin.query(`INSERT INTO connector.binding(tenant_id,id,namespace,environment,endpoint_kind,token_sha256,expires_at)
    VALUES($1,$2,$3,'synthetic_demo','fake',$4,clock_timestamp()+interval '1 hour')`, [w.w.p.tenantId, id, namespace, createHash("sha256").update(randomUUID()).digest("hex")]);
  return { id, namespace };
}
async function staged(w: World, b: { id: string; namespace: string }, kind: string, eventId: string, payload: Record<string, unknown> = {}) {
  await c.admin.query(`INSERT INTO connector.input_event(tenant_id,binding_id,namespace,event_id,kind,subject,revision,payload,semantic_hash,receipt)
    VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,'{}')`, [w.w.p.tenantId, b.id, b.namespace, eventId, kind, `fixture:${kind}_subject`, JSON.stringify(payload), createHash("sha256").update(eventId).digest("hex")]);
}
/** A paid movement imported before its invoice is held by the billing import as INVOICE_REQUIRED. */
async function quarantined(w: World) {
  await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([w.event("paid", { reconciliationId: "d6-early-payment" })]));
  return (await c.admin.query("SELECT id,reason FROM app.billing_quarantine WHERE tenant_id=$1 AND job_id=$2", [w.w.p.tenantId, w.s.jobId])).rows as { id: string; reason: string }[];
}
async function delivery(w: World) {
  const batch = await w.exported(), v = await w.repo.read(w.ctx, w.session, w.s.jobId);
  const action = await w.repo.approveDelivery(w.ctx, w.session, w.s.jobId, { version: "billing-approve-delivery.v1", commandId: randomUUID(), batchId: batch.batchId,
    channel: "fake_sftp", destination: "fictional.invalid", contentHash: v.exports[0]!.jsonHash, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const id = (await c.admin.query("SELECT id FROM app.billing_export_delivery WHERE tenant_id=$1 AND outbox_action_id=$2", [w.w.p.tenantId, action.outboxActionId])).rows[0]!.id as string;
  return { id, outbox: action.outboxActionId as string };
}
const ack = (target: string, kind: "quarantine" | "delivery" = "quarantine", fields: Record<string, unknown> = {}) =>
  ({ version: "connector-exception-ack.v1", commandId: randomUUID(), kind, target, reason: "Fictional: checked with the client, no action", ...fields });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code);

describe("EP-D6 connector exceptions read", () => {
  it("shows each list only to its tenant-wide role, never another company's rows, and refuses a caller with neither role", async () => {
    const a = await world(c), b = await world(c);
    const [ba, bb] = [await binding(a), await binding(b)];
    await staged(a, ba, "work_order", "fixture:d6_a_order"); await staged(a, ba, "billing_status", "fixture:d6_a_billing", { status: "paid" });
    await staged(b, bb, "work_order", "fixture:d6_b_order");
    const [qa] = await quarantined(a); await quarantined(b);
    const owner = await sessionFor(a, a.w.members.owner.member), admin = await sessionFor(a, a.w.members.admin.member);
    const branchAdmin = await sessionFor(a, (await invite(c, a.w, "admin", { kind: "branch", id: a.w.demo.branchId })).member);
    const supervisor = await sessionFor(a, a.w.members.supervisor.member);

    const asOwner = await repo.list(owner);
    expect(asOwner.sync!.rows.map(r => r.namespace)).toEqual([ba.namespace]);
    expect(asOwner.sync!.rows[0]!.lastEvent).toMatchObject({ eventId: "fixture:d6_a_billing" });
    expect(asOwner.staged!.rows.map(r => r.eventId)).toEqual(["fixture:d6_a_order"]);
    expect([asOwner.billingHeld, asOwner.quarantine, asOwner.deliveries, asOwner.cleared]).toEqual([null, null, null, null]);
    expect((await repo.list(admin)).staged!.count).toBe(1);

    const asFinance = await repo.list(a.session);
    expect([asFinance.sync, asFinance.staged]).toEqual([null, null]);
    expect(asFinance.billingHeld!.rows.map(r => [r.eventId, r.status, r.hold])).toEqual([["fixture:d6_a_billing", "paid", "BILLING_COMPOSITION_REQUIRED"]]);
    expect(asFinance.quarantine!.rows.map(r => [r.quarantineId, r.reason])).toEqual([[qa!.id, "INVOICE_REQUIRED"]]);
    expect([asFinance.refusedIntake, asFinance.inboundRejected!.count, asOwner.refusedIntake!.count, asOwner.inboundRejected]).toEqual([null, 0, 0, null]);
    expect(JSON.stringify(asFinance)).not.toContain(b.w.p.tenantId);
    expect(JSON.stringify(asOwner)).not.toContain(bb.namespace);

    for (const s of [branchAdmin, supervisor, randomUUID()]) expect(await code(repo.list(s))).toMatch(/^(NOT_FOUND|UNAUTHENTICATED)$/u);
  });

  it("two connections in one company that share an event id stay two distinct rows, and promoting one leaves the other", async () => {
    const a = await world(c), [b1, b2] = [await binding(a), await binding(a)];
    await staged(a, b1, "work_order", "fixture:d6_shared"); await staged(a, b2, "work_order", "fixture:d6_shared");
    const owner = await sessionFor(a, a.w.members.owner.member);
    const rows = (await repo.list(owner)).staged!.rows;
    expect(rows.map(r => [r.namespace, r.eventId]).sort()).toEqual([[b1.namespace, "fixture:d6_shared"], [b2.namespace, "fixture:d6_shared"]].sort());
    await c.admin.query("INSERT INTO app.connector_promotion(tenant_id,namespace,event_id,command_id,actor_membership_id,result) VALUES($1,$2,$3,$4,$5,'{}')",
      [a.w.p.tenantId, b1.namespace, "fixture:d6_shared", randomUUID(), a.w.members.owner.member.membershipId]);
    expect((await repo.list(owner)).staged!.rows.map(r => r.namespace)).toEqual([b2.namespace]);
  });

  it("a revoked grant sees nothing; a promoted or linked event leaves its list", async () => {
    const w = await world(c), b = await binding(w);
    await staged(w, b, "work_order", "fixture:d6_promoted");
    await c.admin.query("INSERT INTO app.connector_promotion(tenant_id,namespace,event_id,command_id,actor_membership_id,result) VALUES($1,$2,$3,$4,$5,'{}')",
      [w.w.p.tenantId, b.namespace, "fixture:d6_promoted", randomUUID(), w.w.p.membershipId]);
    const owner = await sessionFor(w, w.w.members.owner.member);
    expect((await repo.list(owner)).staged!.count).toBe(0);
    const admin = await sessionFor(w, w.w.members.admin.member);
    await c.admin.query("INSERT INTO app.role_grant_revocation(tenant_id,id,grant_id) VALUES($1,$2,$3)", [w.w.p.tenantId, randomUUID(), w.w.members.admin.grant]);
    expect(await code(repo.list(admin))).toBe("NOT_FOUND");
  });

  it("lists every refused or uncertain delivery state with its next step, and nothing healthy", async () => {
    const states = [
      ["dead_letter", "dead_letter", "approve_again"], ["cancelled", "cancelled", "approve_again"], ["outcome_unknown", "outcome_unknown", "reconcile"],
      ["executing_stuck", "executing_stuck", "reconcile"], ["authorization_expired", "authorization_expired", "approve_again"],
      ["authorization_revoked", "authorization_revoked", "approve_again"], ["healthy", null, null], ["executing_fresh", null, null],
    ] as const;
    for (const [setup, problem, next] of states) {
      const w = await world(c), d = await delivery(w);
      const outbox = (sql: string) => c.admin.query(`UPDATE app.action_outbox SET ${sql} WHERE tenant_id=$1 AND id=$2`, [w.w.p.tenantId, d.outbox]);
      if (setup === "dead_letter" || setup === "cancelled" || setup === "outcome_unknown") await outbox(`status='${setup}'`);
      if (setup === "executing_stuck") await outbox("status='executing',claimed_at=clock_timestamp()-interval '6 minutes'");
      if (setup === "executing_fresh") await outbox("status='executing',claimed_at=clock_timestamp()");
      if (setup === "authorization_expired") await outbox("authorization_expires_at=clock_timestamp()-interval '1 second'");
      if (setup === "authorization_revoked") await c.admin.query("UPDATE app.action_authorization SET revoked_at=clock_timestamp() WHERE id=(SELECT authorization_id FROM app.action_outbox WHERE id=$1)", [d.outbox]);
      const rows = (await repo.list(w.session)).deliveries!.rows;
      expect(rows.map(r => [r.deliveryId, r.problem, r.nextStep]), setup).toEqual(problem ? [[d.id, problem, next]] : []);
      // The ack accepts exactly the listed deliveries: a healthy or fresh one can never be pre-acknowledged and hidden.
      if (problem) expect(await repo.acknowledge(w.session, ack(d.id, "delivery")), setup).toMatchObject({ target: d.id, replayed: false });
      else expect(await code(repo.acknowledge(w.session, ack(d.id, "delivery"))), setup).toBe("NOT_FOUND");
    }
  });
});

describe("EP-D6 acknowledge with a reason", () => {
  it("finance only, authority before the target, replay, conflict, already cleared, audit with the hash only", async () => {
    const w = await world(c), other = await world(c), [q] = await quarantined(w), [foreign] = await quarantined(other);
    const owner = await sessionFor(w, w.w.members.owner.member);
    // No finance grant: NOT_FOUND for a real target and a missing one alike.
    expect(await code(repo.acknowledge(owner, ack(q!.id)))).toBe("NOT_FOUND");
    expect(await code(repo.acknowledge(owner, ack(randomUUID())))).toBe("NOT_FOUND");
    // Finance: another company's row and a missing row are NOT_FOUND.
    expect(await code(repo.acknowledge(w.session, ack(foreign!.id)))).toBe("NOT_FOUND");
    expect(await code(repo.acknowledge(w.session, ack(randomUUID())))).toBe("NOT_FOUND");
    expect(await code(repo.acknowledge(w.session, ack(q!.id, "quarantine", { reason: "   " })))).toBe("INVALID_COMMAND");
    const input = ack(q!.id), first = await repo.acknowledge(w.session, input);
    expect(first).toMatchObject({ kind: "quarantine", target: q!.id, replayed: false });
    expect(await repo.acknowledge(w.session, input)).toMatchObject({ ackId: first.ackId, replayed: true });
    expect(await code(repo.acknowledge(w.session, { ...input, reason: "Fictional: another reason" }))).toBe("COMMAND_CONFLICT");
    // A reused command id is a conflict before any target lookup, even when the other payload's target is missing or of another kind.
    expect(await code(repo.acknowledge(w.session, { ...input, target: randomUUID() }))).toBe("COMMAND_CONFLICT");
    expect(await code(repo.acknowledge(w.session, { ...input, kind: "delivery" }))).toBe("COMMAND_CONFLICT");
    expect(await code(repo.acknowledge(w.session, ack(q!.id)))).toBe("ALREADY_CLEARED");
    const row = (await c.admin.query("SELECT actor_membership_id,reason_sha256,reason_length FROM app.connector_exception_ack WHERE id=$1", [first.ackId])).rows[0]!;
    expect(row).toEqual({ actor_membership_id: w.w.members.finance.member.membershipId, reason_sha256: createHash("sha256").update(input.reason).digest("hex"), reason_length: input.reason.length });
    const audit = (await c.admin.query("SELECT payload FROM app.audit_event WHERE tenant_id=$1 AND event_type='connector.exception_acknowledged'", [w.w.p.tenantId])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]!.payload)).not.toContain("Fictional: checked");
    expect(audit[0]!.payload).toMatchObject({ references: { kind: "quarantine", target: q!.id, reasonLength: String(input.reason.length) }, hashes: { reason: row.reason_sha256 } });
    // The acked row leaves the open list and stays under Cleared.
    const view = await repo.list(w.session);
    expect(view.quarantine!.rows).toEqual([]);
    expect(view.cleared!.rows.map(r => [r.ackId, r.target, r.clearedProblem])).toEqual([[first.ackId, q!.id, null]]);
    await expect(c.admin.query("UPDATE app.connector_exception_ack SET reason_length=1 WHERE id=$1", [first.ackId])).rejects.toBeDefined();
  });

  it("a member whose base role is not finance but who holds the tenant-wide finance grant can ack a delivery on a job that is no longer live", async () => {
    const w = await world(c), d = await delivery(w);
    await c.admin.query("UPDATE app.action_outbox SET status='dead_letter' WHERE id=$1", [d.outbox]);
    const reader = await invite(c, w.w, "read_only", { kind: "tenant", id: w.w.p.tenantId });
    await c.admin.query("INSERT INTO app.role_grant(tenant_id,id,membership_id,role,scope_kind,scope_id) VALUES($1,$2,$3,'finance','tenant',$1)", [w.w.p.tenantId, randomUUID(), reader.member.membershipId]);
    const closed = await c.admin.query("UPDATE app.job SET status='invoiced' WHERE tenant_id=$1 AND id=$2", [w.w.p.tenantId, w.s.jobId]);
    expect(closed.rowCount).toBe(1);
    const session = await sessionFor(w, reader.member);
    expect(await repo.acknowledge(session, ack(d.id, "delivery"))).toMatchObject({ kind: "delivery", target: d.id, replayed: false });
    expect((await repo.list(session)).deliveries!.rows).toEqual([]);
  });
  it("a delivery ack clears only the state it saw: a later failure of the same delivery comes back and can be acknowledged again", async () => {
    const w = await world(c), d = await delivery(w);
    const outbox = (sql: string) => c.admin.query(`UPDATE app.action_outbox SET ${sql} WHERE tenant_id=$1 AND id=$2`, [w.w.p.tenantId, d.outbox]);
    await outbox("status='outcome_unknown',updated_at=clock_timestamp()");
    const first = await repo.acknowledge(w.session, ack(d.id, "delivery"));
    expect((await repo.list(w.session)).deliveries!.rows).toEqual([]);
    expect(await code(repo.acknowledge(w.session, ack(d.id, "delivery")))).toBe("ALREADY_CLEARED");
    // Reconciled into a retry that then dead-letters: a new state, listed again.
    await outbox("status='dead_letter',updated_at=clock_timestamp()+interval '1 second'");
    expect((await repo.list(w.session)).deliveries!.rows.map(r => [r.deliveryId, r.problem])).toEqual([[d.id, "dead_letter"]]);
    const second = await repo.acknowledge(w.session, ack(d.id, "delivery"));
    expect(second.ackId).not.toBe(first.ackId);
    expect((await repo.list(w.session)).cleared!.rows.map(r => [r.target, r.clearedProblem])).toEqual([[d.id, "dead_letter"], [d.id, "outcome_unknown"]]);
    // Same problem but the outbox row moved on (a new attempt): also a new state.
    await outbox("updated_at=clock_timestamp()+interval '2 seconds'");
    expect((await repo.list(w.session)).deliveries!.rows.map(r => r.deliveryId)).toEqual([d.id]);
  });
});

describe("D6/D6b tenant setting guard (0809)", () => {
  it("a malformed app.tenant_id is the routines' own NOT_FOUND, never a 22P02 cast error", async () => {
    const w = await world(c), owner = await sessionFor(w, w.w.members.owner.member);
    const calls: [string, unknown[]][] = [
      ["SELECT app.connector_exceptions($1)", [owner]],
      ["SELECT app.connector_exception_ack($1,$2,'quarantine',$3,'Fictional reason')", [w.session, randomUUID(), randomUUID()]],
      ["SELECT app.connector_exception_ack_inbound($1,$2,'fixture:ns','fixture:e','Fictional reason')", [w.session, randomUUID()]],
    ];
    for (const setting of ["not-a-uuid", "00000000-0000-0000-0000-00000000000g", " "]) for (const [sql, values] of calls) {
      const client = await c.runtime.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [setting]);
        const code = await client.query(sql, values).then(() => "ok", (e: { code?: string }) => e.code);
        expect(code, `${setting}: ${sql}`).toBe("P0002");
      } finally { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    }
  });
});
