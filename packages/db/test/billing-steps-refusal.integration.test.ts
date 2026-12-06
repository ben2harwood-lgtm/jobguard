import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifiedTenantContextFromMembership, withTenant } from "../src/index.js";
import { cluster, world, type World } from "./contractor-billing-fixtures.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";

// Billing command steps, behaviour (#1234 Neon r1 LATER). billing-writers-authority pins from the catalogue that each step asks
// app.cb_authority for write authority before its first write. This file calls the steps directly, as the runtime role in a
// tenant transaction, and proves the call is refused with BILLING_FORBIDDEN for a session without the finance grant, and for a
// finance session whose grant is revoked part way through a command (after cb_begin has written its processing receipt in the
// same transaction). A control call with the finance session gets past authority each time, so a refusal is the authority check
// and not a later one. Every transaction here rolls back.
let c: Awaited<ReturnType<typeof cluster>>;
beforeAll(async () => { c = await cluster(); }, 240_000);
afterAll(async () => { await c?.close(); });

type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
type Step = "cb_begin" | "cb_derive" | "cb_complete" | "cb_delivery_step";
const ROLLBACK = Symbol("rollback");

// Runs work in one tenant transaction for that context and always rolls it back. The outcome says whether work returned
// (with its value) or threw (with the database error message), so a refusal can never pass for a return or the other way round.
type Outcome = { ok: true; value: unknown } | { ok: false; error: string };
async function inTx(ctx: World["ctx"], work: (db: Client) => Promise<unknown>): Promise<Outcome> {
  let value: unknown;
  try {
    await withTenant(c.runtime, ctx, async db => { value = await work(db.$client as unknown as Client); throw ROLLBACK; });
  } catch (e) {
    if (e === ROLLBACK) return { ok: true, value };
    return { ok: false, error: (e as Error).message };
  }
  throw new Error("unreachable: inTx always rolls back");
}

const importPayload = { events: [] };
const begin = (db: Client, session: string, w: World, command: string) =>
  db.query("SELECT app.cb_begin($1,$2,$3,'ImportBillingStatus',$4::jsonb) r", [session, w.s.jobId, command, JSON.stringify(importPayload)]);
function call(step: Step, db: Client, session: string, w: World, command: string, outbox: string) {
  switch (step) {
    case "cb_begin": return begin(db, session, w, command);
    case "cb_derive": return db.query("SELECT app.cb_derive($1,$2,$3,'fictional','INV-REFUSAL','not-the-hash','{}'::jsonb) r", [session, w.s.jobId, command]);
    case "cb_complete": return db.query("SELECT app.cb_complete($1,$2,$3,'{}'::jsonb) r", [session, w.s.jobId, command]);
    case "cb_delivery_step": return db.query("SELECT app.cb_delivery_step($1,$2,$3,'claim','{}'::jsonb) r", [session, w.s.jobId, outbox]);
  }
}

// A finance-approved export delivery, so cb_delivery_step has a real outbox row whose authorisation belongs to the finance member.
async function approvedDelivery(w: World): Promise<string> {
  const batch = await w.exported(), view = await w.repo.read(w.ctx, w.session, w.s.jobId);
  return (await w.repo.approveDelivery(w.ctx, w.session, w.s.jobId, { version: "billing-approve-delivery.v1", commandId: randomUUID(),
    batchId: batch.batchId, channel: "fake_api", destination: "fictional.invalid", contentHash: view.exports[0]!.jsonHash,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() })).outboxActionId;
}

const steps: Step[] = ["cb_begin", "cb_derive", "cb_complete", "cb_delivery_step"];

describe("billing command steps refuse callers without live finance authority", () => {
  it("control: the finance session gets past authority at every step", async () => {
    const w = await world(c), outbox = await approvedDelivery(w);
    for (const step of steps) {
      const command = randomUUID();
      const result = await inTx(w.ctx, async db => {
        if (step === "cb_derive" || step === "cb_complete") await begin(db, w.session, w, command);
        return (await call(step, db, w.session, w, command, outbox)).rows[0]!.r;
      });
      // cb_derive is past authority and the receipt check when it compares the fact hash; the others return.
      if (step === "cb_derive") expect(result, step).toEqual({ ok: false, error: "BILLING_STALE" });
      else expect(result, step).toMatchObject({ ok: true });
    }
  }, 240_000);

  it("a session for a member without the finance grant is refused at every step", async () => {
    const w = await world(c), outbox = await approvedDelivery(w), supervisor = w.w.members.supervisor.member, session = randomUUID();
    await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '1 hour')`,
      [session, w.w.p.tenantId, supervisor.membershipId, supervisor.identityUserId, digestOf(session)]);
    const ctx = verifiedTenantContextFromMembership(supervisor, { kind: "contractor_practice", credential: session });
    for (const step of steps) {
      expect(await inTx(ctx, async db => (await call(step, db, session, w, randomUUID(), outbox)).rows[0]!.r), step)
        .toEqual({ ok: false, error: "BILLING_FORBIDDEN" });
    }
  }, 240_000);

  // One world per step: a revocation is permanent, and each case revokes the finance grant while its own transaction is open.
  for (const step of steps) {
    it(`${step}: a finance grant revoked part way through a command is refused at the next step`, async () => {
      const w = await world(c), outbox = await approvedDelivery(w), command = randomUUID();
      // The setup must finish before the step under test runs, so a refusal from cb_begin cannot stand in for the step's own.
      let setupDone = false;
      const result = await inTx(w.ctx, async db => {
        if (step === "cb_derive" || step === "cb_complete") await begin(db, w.session, w, command);
        // Committed on another connection, while this transaction is open.
        await c.admin.query("INSERT INTO app.role_grant_revocation(tenant_id,id,grant_id) VALUES($1,$2,$3)",
          [w.w.p.tenantId, randomUUID(), w.w.members.finance.grant]);
        setupDone = true;
        return (await call(step, db, w.session, w, command, outbox)).rows[0]!.r;
      });
      expect(setupDone, `${step} setup completed`).toBe(true);
      expect(result).toEqual({ ok: false, error: "BILLING_FORBIDDEN" });
    }, 240_000);
  }
});
