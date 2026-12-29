// EP-D6b (migration 0795, docs/planning/enterprise-r1-d6b-refused-intake-plan.md rev 2): the refused intake log and
// rejected inbound delivery reports on real PostgreSQL. Made-up data only; tokens are generated at runtime.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectorExceptionsRepository } from "../src/index.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { cluster, world, type World } from "./contractor-billing-fixtures.js";

let c: Awaited<ReturnType<typeof cluster>>, repo: ConnectorExceptionsRepository;
beforeAll(async () => { c = await cluster(); repo = new ConnectorExceptionsRepository(c.runtime); }, 240_000);
afterAll(async () => { await c?.close(); });

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code === "P0001" ? e.message : e.code);
async function sessionFor(w: World, member: { membershipId: string; identityUserId: string }) {
  const session = randomUUID();
  await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [session, w.w.p.tenantId, member.membershipId, member.identityUserId, digestOf(session)]);
  return session;
}
/** A push binding (or, with machine, a machine connection over the same binding) whose token only this test knows. */
async function binding(w: World, opts: { machine?: boolean; expired?: boolean } = {}) {
  const id = randomUUID(), namespace = `fixture:d6b_${randomUUID().replaceAll("-", "")}`, token = randomBytes(32).toString("hex");
  await c.admin.query(`INSERT INTO connector.binding(tenant_id,id,namespace,environment,endpoint_kind,token_sha256,expires_at)
    VALUES($1,$2,$3,'synthetic_demo','fake',$4,clock_timestamp()+$5::interval)`, [w.w.p.tenantId, id, namespace, sha(token), opts.expired ? "-1 second" : "1 hour"]);
  if (opts.machine) await c.admin.query(`INSERT INTO connector.machine_connection(tenant_id,id,machine_actor,client_contract,sponsor) VALUES($1,$2,$3,'fixture:contract',$4)`,
    [w.w.p.tenantId, id, randomUUID(), w.w.members.owner.member.membershipId]);
  return { id, namespace, token };
}
async function as<T>(role: string, run: (db: PoolClient) => Promise<T>) {
  const db = await c.admin.connect();
  try { await db.query("BEGIN"); await db.query(`SET LOCAL ROLE ${role}`); const r = await run(db); await db.query("COMMIT"); return r; }
  catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
}
const note = (b: { id: string; token: string }, record: Record<string, unknown>, token = b.token) =>
  as("jobguard_connector", db => db.query("SELECT connector.note_refusal($1,$2,$3::jsonb)", [b.id, token, JSON.stringify(record)]));
const machineNote = (b: { id: string; token: string }, record: Record<string, unknown>, token = b.token) =>
  as("jobguard_machine", db => db.query("SELECT connector.machine_note_refusal($1,$2,$3::jsonb)", [b.id, token, JSON.stringify(record)]));
const rows = async (w: World) => (await c.admin.query("SELECT binding_id,transport,reason,event_id,body_sha256,body_bytes FROM connector.intake_refusal WHERE tenant_id=$1 ORDER BY received_at,id", [w.w.p.tenantId])).rows;
async function staged(w: World, b: { id: string; namespace: string }, eventId: string, outcome: "rejected" | "received") {
  await c.admin.query(`INSERT INTO connector.input_event(tenant_id,binding_id,namespace,event_id,kind,subject,revision,payload,semantic_hash,receipt)
    VALUES($1,$2,$3,$4,'export_delivery',$5,1,$6,$7,'{}')`, [w.w.p.tenantId, b.id, b.namespace, eventId, `fixture:batch_${eventId.slice(8)}`, JSON.stringify({ outcome }), sha(eventId + b.namespace)]);
}
const inbound = (namespace: string, eventId: string, fields: Record<string, unknown> = {}) =>
  ({ version: "connector-exception-inbound-ack.v1", commandId: randomUUID(), namespace, eventId, reason: "Fictional: the finance system rejected the batch, resent", ...fields });

describe("EP-D6b refused intake log", () => {
  it("records each reason under the binding's tenant, never the record's, with no body; refuses forged or wrong-transport records", async () => {
    const w = await world(c), other = await world(c), b = await binding(w), m = await binding(w, { machine: true });
    const body = sha("fictional body");
    await note(b, { transport: "push_webhook", reason: "SIGNATURE_INVALID" });
    await note(b, { transport: "push_api", reason: "SCHEMA_INVALID", event_id: null, body_sha256: body, body_bytes: 120 });
    await note(b, { transport: "push_api", reason: "INTAKE_REFUSED", event_id: "fixture:e1", body_sha256: body, body_bytes: 120 });
    for (const reason of ["AUTHORITY_MISMATCH", "CAPABILITY_NOT_LISTED", "MALFORMED_BODY"]) await machineNote(m, { transport: "machine", reason });
    expect((await rows(w)).map(r => [r.binding_id, r.transport, r.reason, r.event_id, r.body_bytes])).toEqual([
      [b.id, "push_webhook", "SIGNATURE_INVALID", null, null], [b.id, "push_api", "SCHEMA_INVALID", null, 120], [b.id, "push_api", "INTAKE_REFUSED", "fixture:e1", 120],
      [m.id, "machine", "AUTHORITY_MISMATCH", null, null], [m.id, "machine", "CAPABILITY_NOT_LISTED", null, null], [m.id, "machine", "MALFORMED_BODY", null, null]]);
    expect(await rows(other)).toEqual([]);
    for (const bad of [{ transport: "push_api", reason: "SIGNATURE_INVALID", tenant_id: other.w.p.tenantId },
      { transport: "push_api", reason: "AUTHORITY_MISMATCH" }, { transport: "machine", reason: "SIGNATURE_INVALID" },
      { transport: "push_api", reason: "TOO_LARGE" }, { transport: "push_api", reason: "SCHEMA_INVALID", body_bytes: 16385 },
      { transport: "push_api", reason: "SCHEMA_INVALID", event_id: "not a fixture" }, { transport: "push_api", reason: "SCHEMA_INVALID", body_sha256: "zz" }])
      expect(await code(note(b, bad)), JSON.stringify(bad)).toBe("22023");
    expect(await code(machineNote(m, { transport: "push_api", reason: "SIGNATURE_INVALID" }))).toBe("22023");
    expect((await rows(w)).length).toBe(6);
  });

  it("a wrong token or unknown binding records nothing; the push writer refuses machine connections and each role calls only its own writer", async () => {
    const w = await world(c), b = await binding(w), m = await binding(w, { machine: true });
    await note(b, { transport: "push_api", reason: "SIGNATURE_INVALID" }, randomBytes(32).toString("hex"));
    await note({ id: randomUUID(), token: b.token }, { transport: "push_api", reason: "SIGNATURE_INVALID" });
    await note(m, { transport: "push_api", reason: "SIGNATURE_INVALID" });
    await machineNote(b, { transport: "machine", reason: "SIGNATURE_INVALID" });
    await machineNote(m, { transport: "machine", reason: "SIGNATURE_INVALID" }, randomBytes(32).toString("hex"));
    expect(await rows(w)).toEqual([]);
    const can = async (role: string, fn: string) => (await c.admin.query("SELECT has_function_privilege($1,$2,'EXECUTE') yes", [role, fn])).rows[0]!.yes;
    expect(await can("jobguard_connector", "connector.note_refusal(uuid,text,jsonb)")).toBe(true);
    expect(await can("jobguard_machine", "connector.machine_note_refusal(uuid,text,jsonb)")).toBe(true);
    for (const [role, fn] of [["jobguard_machine", "connector.note_refusal(uuid,text,jsonb)"], ["jobguard_connector", "connector.machine_note_refusal(uuid,text,jsonb)"],
      ["jobguard_runtime", "connector.note_refusal(uuid,text,jsonb)"], ["jobguard_runtime", "connector.machine_note_refusal(uuid,text,jsonb)"],
      ["public", "connector.note_refusal(uuid,text,jsonb)"], ["jobguard_connector", "connector.record_refusal(connector.binding,boolean,jsonb,boolean)"]] as const)
      expect(await can(role, fn), `${role} ${fn}`).toBe(false);
    for (const role of ["jobguard_runtime", "jobguard_connector", "jobguard_machine"])
      for (const table of ["connector.intake_refusal", "connector.intake_refusal_overflow"])
        expect((await c.admin.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') yes", [role, table])).rows[0]!.yes, `${role} ${table}`).toBe(false);
  });

  it("inactive connections with a matching token are CONNECTION_INACTIVE, and the refusal scope widens nothing", async () => {
    const w = await world(c), expired = await binding(w, { expired: true }), revoked = await binding(w);
    await c.admin.query("UPDATE connector.binding SET revoked_at=clock_timestamp() WHERE id=$1", [revoked.id]);
    const [mRevoked, mDisconnected, mExpired] = [await binding(w, { machine: true }), await binding(w, { machine: true }), await binding(w, { machine: true, expired: true })];
    await c.admin.query("UPDATE connector.machine_connection SET revoked_at=clock_timestamp() WHERE id=$1", [mRevoked.id]);
    await c.admin.query("UPDATE connector.machine_connection SET disconnected_at=clock_timestamp() WHERE id=$1", [mDisconnected.id]);
    await note(expired, { transport: "push_api", reason: "INTAKE_REFUSED", event_id: "fixture:e2", body_sha256: sha("x"), body_bytes: 1 });
    await note(revoked, { transport: "push_webhook", reason: "SIGNATURE_INVALID" });
    for (const m of [mRevoked, mDisconnected, mExpired]) await machineNote(m, { transport: "machine", reason: "INTAKE_REFUSED" });
    expect((await rows(w)).map(r => [r.binding_id, r.reason, r.event_id, r.body_sha256])).toEqual(
      [expired, revoked, mRevoked, mDisconnected, mExpired].map(b => [b.id, "CONNECTION_INACTIVE", null, null]));
    // The log's scope never admits a staged input for the expired binding, and no scope row survives.
    expect(await code(as("jobguard_connector", db => db.query("SELECT connector.intake($1,$2,$3::jsonb)", [expired.id, expired.token,
      JSON.stringify({ version: "connector-input.v1", eventId: "fixture:late", subject: "fixture:s", revision: 1, kind: "work_order", document: "fixture:d" })])))).toBe("42501");
    expect((await c.admin.query("SELECT count(*)::int n FROM control_plane.lp11_connector_refusal_scope")).rows[0]!.n).toBe(0);
    expect((await c.admin.query("SELECT count(*)::int n FROM connector.input_event WHERE tenant_id=$1", [w.w.p.tenantId])).rows[0]!.n).toBe(0);
  });

  it("caps at 30 rows per reason per binding per day (0808), counts the rest exactly under concurrency; rows are immutable", async () => {
    const w = await world(c), b = await binding(w);
    // A flood of one reason (195 bad signatures) no longer fills the day for the others.
    await c.admin.query(`INSERT INTO connector.intake_refusal(tenant_id,id,binding_id,transport,reason)
      SELECT $1,gen_random_uuid(),$2,'push_api','SIGNATURE_INVALID' FROM generate_series(1,195)`, [w.w.p.tenantId, b.id]);
    await c.admin.query(`INSERT INTO connector.intake_refusal(tenant_id,id,binding_id,transport,reason)
      SELECT $1,gen_random_uuid(),$2,'push_api','SCHEMA_INVALID' FROM generate_series(1,28)`, [w.w.p.tenantId, b.id]);
    await Promise.all(Array.from({ length: 25 }, () => note(b, { transport: "push_api", reason: "SCHEMA_INVALID" })));
    await note(b, { transport: "push_api", reason: "SIGNATURE_INVALID" });
    await note(b, { transport: "push_api", reason: "MALFORMED_BODY" });
    expect((await c.admin.query("SELECT reason,count(*)::int n FROM connector.intake_refusal WHERE binding_id=$1 GROUP BY reason ORDER BY reason", [b.id])).rows)
      .toEqual([{ reason: "MALFORMED_BODY", n: 1 }, { reason: "SCHEMA_INVALID", n: 30 }, { reason: "SIGNATURE_INVALID", n: 195 }]);
    expect((await c.admin.query("SELECT reason,count::int FROM connector.intake_refusal_overflow WHERE binding_id=$1 ORDER BY reason", [b.id])).rows)
      .toEqual([{ reason: "SCHEMA_INVALID", count: 23 }, { reason: "SIGNATURE_INVALID", count: 1 }]);
    // Another binding of the same company has its own caps.
    const other = await binding(w);
    await note(other, { transport: "push_api", reason: "SIGNATURE_INVALID" });
    expect((await c.admin.query("SELECT count(*)::int n FROM connector.intake_refusal WHERE binding_id=$1", [other.id])).rows[0]!.n).toBe(1);
    for (const sql of ["UPDATE connector.intake_refusal SET reason='INTAKE_REFUSED' WHERE binding_id=$1", "DELETE FROM connector.intake_refusal WHERE binding_id=$1",
      "DELETE FROM connector.intake_refusal_overflow WHERE binding_id=$1"])
      await expect(c.admin.query(sql, [b.id])).rejects.toThrow();
    const owner = await sessionFor(w, w.w.members.owner.member);
    const view = (await repo.list(owner)).refusedIntake!;
    expect([view.count, view.more, view.rows.length]).toEqual([227, true, 20]);
    expect(view.overflow).toEqual(["SCHEMA_INVALID", "SIGNATURE_INVALID"].map(reason => ({ bindingId: b.id, day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), reason, count: reason === "SCHEMA_INVALID" ? 23 : 1 })));
  });

  it("shows refusals to owner and tenant-wide admin only, rejected reports to finance only, never another company's", async () => {
    const a = await world(c), other = await world(c), ba = await binding(a), bo = await binding(other);
    await note(ba, { transport: "push_api", reason: "SIGNATURE_INVALID" }); await note(bo, { transport: "push_api", reason: "SIGNATURE_INVALID" });
    await staged(a, ba, "fixture:rej_a", "rejected"); await staged(a, ba, "fixture:ok_a", "received"); await staged(other, bo, "fixture:rej_o", "rejected");
    const owner = await sessionFor(a, a.w.members.owner.member), admin = await sessionFor(a, a.w.members.admin.member);
    for (const s of [owner, admin]) {
      const v = await repo.list(s);
      expect(v.refusedIntake!.rows.map(r => [r.bindingId, r.reason])).toEqual([[ba.id, "SIGNATURE_INVALID"]]);
      expect(v.inboundRejected).toBeNull();
    }
    const fin = await repo.list(a.session);
    expect(fin.refusedIntake).toBeNull();
    expect(fin.inboundRejected!.rows.map(r => [r.namespace, r.eventId, r.subject])).toEqual([[ba.namespace, "fixture:rej_a", "fixture:batch_rej_a"]]);
    expect(JSON.stringify(fin) + JSON.stringify(await repo.list(owner))).not.toContain(bo.id);
  });
});

describe("EP-D6b rejected inbound delivery acknowledgement", () => {
  it("is keyed by (namespace, event id): same event id in two namespaces clears separately; finance only; replay, conflict, already cleared; audit hash only", async () => {
    const w = await world(c), [b1, b2] = [await binding(w), await binding(w)];
    await staged(w, b1, "fixture:shared_rej", "rejected"); await staged(w, b2, "fixture:shared_rej", "rejected"); await staged(w, b1, "fixture:accepted", "received");
    const owner = await sessionFor(w, w.w.members.owner.member);
    const first = inbound(b1.namespace, "fixture:shared_rej");
    expect(await code(repo.acknowledgeInbound(owner, first))).toBe("NOT_FOUND");
    expect(await code(repo.acknowledgeInbound(w.session, inbound(b1.namespace, "fixture:accepted")))).toBe("NOT_FOUND");
    expect(await code(repo.acknowledgeInbound(w.session, inbound(b1.namespace, "fixture:missing")))).toBe("NOT_FOUND");
    const done = await repo.acknowledgeInbound(w.session, first);
    expect(done).toMatchObject({ namespace: b1.namespace, eventId: "fixture:shared_rej", replayed: false });
    expect(await repo.acknowledgeInbound(w.session, first)).toMatchObject({ ackId: done.ackId, replayed: true });
    expect(await code(repo.acknowledgeInbound(w.session, { ...first, eventId: "fixture:other" }))).toBe("COMMAND_CONFLICT");
    expect(await code(repo.acknowledgeInbound(w.session, inbound(b1.namespace, "fixture:shared_rej")))).toBe("ALREADY_CLEARED");
    const v = await repo.list(w.session);
    expect(v.inboundRejected!.rows.map(r => r.namespace)).toEqual([b2.namespace]);
    expect(v.cleared!.rows.map(r => [r.kind, r.target, r.namespace, r.eventId])).toEqual([["inbound_rejection", null, b1.namespace, "fixture:shared_rej"]]);
    const audit = (await c.admin.query("SELECT payload FROM app.audit_event WHERE tenant_id=$1 AND subject_ref=$2", [w.w.p.tenantId, done.ackId])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain("Fictional: the finance");
    expect(JSON.stringify(audit[0])).toContain(sha(first.reason));
    // The 0793 ack's own command ids stay unique across both routines.
    expect(await code(repo.acknowledge(w.session, { version: "connector-exception-ack.v1", commandId: first.commandId, kind: "quarantine", target: randomUUID(), reason: first.reason }))).toBe("COMMAND_CONFLICT");
  });
});
