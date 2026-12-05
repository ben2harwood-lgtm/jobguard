// EP-D3: the PostgreSQL half of the D2 answer sheet for export delivery, billing status and connector links
// (docs/contracts/connector-expected-outcomes-v1.md EO-06, EO-07, EO-11, EO-13). Expected values come from
// docs/fixtures/connector-expected-outcomes-v1.json. The shared billing world is D2's INV-1: a £1,000 order line and
// the £240 approved extra (£1,240 / £248 / £1,488).
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { derivedUuid, withTenant } from "../src/index.js";
import { ContractorBillingDelivery } from "../src/contractor-billing-delivery.js";
import type { OutboundAdapter } from "../src/outbox.js";
import { cluster, code, world, type World } from "./contractor-billing-fixtures.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fx: any = JSON.parse(readFileSync(new URL("../../../docs/fixtures/connector-expected-outcomes-v1.json", import.meta.url), "utf8"));
const expected = (id: string) => fx.cases.find((c: any) => c.id === id).expected;
const pence = (n: number | string) => ({ numerator: String(n), denominator: "1" });

let c: Awaited<ReturnType<typeof cluster>>, connector: Pool;
beforeAll(async () => {
  c = await cluster();
  const login = `d3_connector_${randomUUID().replaceAll("-", "")}`, password = randomUUID();
  await c.admin.query(`CREATE ROLE ${login} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${password}'; GRANT jobguard_connector TO ${login}`);
  connector = new Pool({ ...c.admin.options, user: login, password, max: 2 });
}, 240_000);
afterAll(async () => { await connector?.end(); await c?.close(); vi.unstubAllEnvs(); });

const token = "fictional-d3-connector-token-0001";
async function binding(w: World, namespace = `fixture:d3_${randomUUID().replaceAll("-", "")}`) {
  const id = randomUUID();
  await c.admin.query(`INSERT INTO connector.binding(tenant_id,id,namespace,environment,endpoint_kind,token_sha256,expires_at)
    VALUES($1,$2,$3,'synthetic_demo','fake',$4,clock_timestamp()+interval '1 hour')`, [w.w.p.tenantId, id, namespace, createHash("sha256").update(token).digest("hex")]);
  return { id, namespace };
}
async function asConnector<T>(run: (db: PoolClient) => Promise<T>) {
  const db = await connector.connect();
  try { await db.query("BEGIN"); await db.query("SET LOCAL ROLE jobguard_connector"); const r = await run(db); await db.query("COMMIT"); return r; }
  catch (error) { await db.query("ROLLBACK"); throw error; } finally { db.release(); }
}
const intake = (bindingId: string, input: unknown) => asConnector(async db => (await db.query("SELECT connector.intake($1,$2,$3::jsonb) receipt", [bindingId, token, JSON.stringify(input)])).rows[0]!.receipt);
const view = (w: World) => w.repo.read(w.ctx, w.session, w.s.jobId);
const lineOf = (v: Awaited<ReturnType<typeof view>>, id: string) => v.invoices[0]!.projection.lines.find((l: any) => l.lineId === id)!;
const fullPayment = (w: World, overrides: Record<string, unknown> = {}) => w.event("paid", { effectiveAt: "2026-10-03T12:00:00Z", reconciliationId: "d2-full-payment",
  amount: { netPence: 124000, vatPence: 24800, grossPence: 148800 }, ...overrides });

describe("EO-06 export delivery outcome unknown, on the stored outbox", () => {
  type Provider = "accepted" | "unresolved" | "not_accepted";
  /** A made-up provider. `effects` counts deliveries the provider really took; every answer to a send is "unknown". */
  function provider(kind: Provider) {
    const state = { sends: 0, effects: 0 };
    const adapter: OutboundAdapter = { name: "fake_sftp", supportsProviderDeduplication: true,
      async deliver() { state.sends++; if (kind === "accepted") state.effects++; return { kind: "outcome_unknown", code: "FICTIONAL_UNKNOWN" }; },
      async reconcile() { return kind === "accepted" ? "succeeded" : kind === "unresolved" ? "unknown" : "not_found"; } };
    return { adapter, state };
  }
  async function delivery(w: World) {
    const batch = await w.exported(), v = await view(w);
    return w.repo.approveDelivery(w.ctx, w.session, w.s.jobId, { version: "billing-approve-delivery.v1", commandId: randomUUID(), batchId: batch.batchId,
      channel: "fake_sftp", destination: "fictional.invalid", contentHash: v.exports[0]!.jsonHash, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  }
  const status = async (w: World) => (await view(w)).deliveries[0]!.status as string;
  const pureKey: Record<Provider, string> = { accepted: "unknown_accepted", unresolved: "unknown_unresolved", not_accepted: "unknown_not_accepted" };

  for (const kind of ["accepted", "unresolved", "not_accepted"] as const) {
    it(`${kind}: deliver, deliver again, reconcile, deliver again`, async () => {
      const e = expected("EO-06").pure[pureKey[kind]], w = await world(c), action = await delivery(w), p = provider(kind);
      const run = new ContractorBillingDelivery(c.runtime, new Map([[p.adapter.name, p.adapter]]));
      const seen: string[] = [];
      await run.execute(w.ctx, w.session, w.s.jobId, action.outboxActionId); seen.push(await status(w));
      // A second delivery of an uncertain send never resends.
      await run.execute(w.ctx, w.session, w.s.jobId, action.outboxActionId); seen.push(await status(w));
      expect(p.state.sends).toBe(1);
      await run.reconcile(w.ctx, w.session, w.s.jobId, action.outboxActionId);
      const reconciled = (await c.admin.query("SELECT provider_reference FROM app.action_attempt WHERE action_id=$1 AND outcome='reconciled'", [action.outboxActionId])).rows;
      seen.push(kind === "unresolved" ? (reconciled.length === 0 ? "unknown" : "recorded") : reconciled[0]!.provider_reference);
      await run.execute(w.ctx, w.session, w.s.jobId, action.outboxActionId); seen.push(await status(w));
      expect(seen).toEqual(e.results);
      expect(p.state.effects).toBe(e.simulatedEffects);
      // Only a durable reconciliation showing safe non-delivery released a second send.
      expect(p.state.sends).toBe(kind === "not_accepted" ? 2 : 1);
    });
  }

  it("a retry after safe non-delivery still needs current authority: a revoked approval sends nothing", async () => {
    const w = await world(c), action = await delivery(w), p = provider("not_accepted");
    const run = new ContractorBillingDelivery(c.runtime, new Map([[p.adapter.name, p.adapter]]));
    await run.execute(w.ctx, w.session, w.s.jobId, action.outboxActionId);
    await run.reconcile(w.ctx, w.session, w.s.jobId, action.outboxActionId);
    await c.admin.query("UPDATE app.action_authorization SET revoked_at=clock_timestamp() WHERE id=(SELECT authorization_id FROM app.action_outbox WHERE id=$1)", [action.outboxActionId]);
    expect(await code(run.execute(w.ctx, w.session, w.s.jobId, action.outboxActionId))).toBe("BILLING_FORBIDDEN");
    expect(p.state.sends).toBe(1);
  });
});

describe("EO-07 invoice status before the export is acknowledged", () => {
  for (const order of ["invoice first", "acknowledgement first"] as const) {
    it(`${order}: the acknowledgement stages with no domain effect and changes no billing figure`, async () => {
      const e = expected("EO-07"), w = await world(c), invoice = await w.invoice(), b = await binding(w);
      const batch = (await c.admin.query("SELECT id FROM app.billing_export_batch WHERE tenant_id=$1 AND job_id=$2", [w.w.p.tenantId, w.s.jobId])).rows[0]!;
      const ack = { version: "connector-input.v1", eventId: `fixture:ack_${randomUUID().replaceAll("-", "")}`, kind: "export_delivery",
        subject: `fixture:export_${(batch.id as string).replaceAll("-", "")}`, revision: 1, outcome: "received" };
      let receipt: any;
      if (order === "acknowledgement first") receipt = await intake(b.id, ack);
      await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([invoice]));
      const figures = await view(w);
      if (order === "invoice first") receipt = await intake(b.id, ack);
      expect(receipt).toMatchObject(e.stored.ackReceipt);
      const v = await view(w);
      expect(v.invoices).toEqual(figures.invoices);
      expect(lineOf(v, "extra").billedNet).toEqual(pence(e.pure.extraBilledNetPence));
      expect(v.invoices[0]!.projection.totals.billedNet).toEqual(pence(e.pure.invoiceBilledNetPence));
      expect(v.invoices[0]!.projection.totals.paidNet).toEqual(pence(e.pure.paidNetPence));
      expect(v.invoices[0]!.projection.totals.matchedExtraNet).toEqual(pence(e.pure.matchedExtraNet));
      expect(v.invoices[0]!.projection.held).toEqual(e.pure.held);
      // A money field on the acknowledgement is refused at the SQL boundary.
      await expect(intake(b.id, { ...ack, eventId: `${ack.eventId}_money`, amount: { netPence: 1 } })).rejects.toBeDefined();
    });
  }
});

describe("EO-11 a connector cannot link a rejected billing fact", () => {
  it("every connector status refuses to link an ENT-6 import whose fact for that event is a rejection", async () => {
    const e = expected("EO-11"), w = await world(c), invoice = await w.invoice();
    await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([invoice]));
    const b = await binding(w);
    for (const status of ["billed", "paid", "reversed"]) {
      const eventId = `fixture:rejected_${status}_${randomUUID().replaceAll("-", "")}`;
      await intake(b.id, { version: "connector-input.v1", eventId, kind: "billing_status", subject: `fixture:invoice_${status}`, revision: 1, status });
      const imported = await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([w.event("rejected", { sourceEventId: eventId, effectiveAt: "2026-10-03T12:00:00Z",
        amount: { netPence: 24000, vatPence: 4800, grossPence: 28800 } })]));
      await expect(withTenant(c.runtime, w.ctx, db => db.$client.query("SELECT app.connector_promotion($1,$2,$3,$4,$5::jsonb) value",
        [w.session, b.namespace, eventId, derivedUuid(`${w.w.p.tenantId}:${b.namespace}:${eventId}`), JSON.stringify({ version: "connector-billing-status-link.v1", billingImport: imported.importId })])),
        status).rejects.toMatchObject({ message: e.stored.connectorCannotLinkRejection });
    }
    expect((await c.admin.query("SELECT count(*)::int n FROM app.connector_promotion WHERE tenant_id=$1", [w.w.p.tenantId])).rows[0]!.n).toBe(0);
  });
});

describe("EO-13 the same billing event key twice", () => {
  it("an identical repeat equals one delivery; a changed gross under the same key is BILLING_CONFLICT and the first stored result is kept", async () => {
    const e = expected("EO-13"), once = await world(c), twice = await world(c);
    for (const w of [once, twice]) await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([await w.invoice()]));
    const sourceEventId = `d2-payment-${randomUUID()}`;
    await once.repo.import(once.ctx, once.session, once.s.jobId, once.importInput([fullPayment(once, { sourceEventId })]));
    await twice.repo.import(twice.ctx, twice.session, twice.s.jobId, twice.importInput([fullPayment(twice, { sourceEventId })]));
    await twice.repo.import(twice.ctx, twice.session, twice.s.jobId, twice.importInput([fullPayment(twice, { sourceEventId })]));
    const projection = async (w: World) => (await view(w)).invoices.map(i => i.projection);
    expect(e.pure.repeatEqualsSingle).toBe(true);
    expect(await projection(twice)).toEqual(await projection(once));
    const kept = await projection(twice);
    expect(await code(twice.repo.import(twice.ctx, twice.session, twice.s.jobId, twice.importInput([fullPayment(twice, { sourceEventId,
      amount: { netPence: 124000, vatPence: 24700, grossPence: 148700 } })])))).toBe(e.pure.changed);
    expect(e.stored.firstResultKept).toBe(true);
    expect(await projection(twice)).toEqual(kept);
  });
});
