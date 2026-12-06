// EP-D3: the PostgreSQL half of the D2 answer sheet (docs/contracts/connector-expected-outcomes-v1.md). Every expected value
// is read from docs/fixtures/connector-expected-outcomes-v1.json, never from the code under test. The pure half runs in
// apps/api/src/contractor/connector-expected-outcomes.test.ts; this file runs the cases D2 marked "NOT RUN HERE".
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeWorkOrderCsv, referenceApprovalRulesV1 } from "@jobguard/core";
import {
  ContractorRepository, SorRepository, WorkOrderRepository, prepareWorkOrderDemo,
  type AuthenticatedMembership, type WorkOrderDemo,
} from "../src/index.js";
import { seedActiveContractorAgreement } from "./contractor-agreement-test-fixture.js";
import { closeWorkFixture, createWorkFixture, type WorkFixture } from "./job-work-state-fixtures.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const fx: any = JSON.parse(readFileSync(new URL("../../../docs/fixtures/connector-expected-outcomes-v1.json", import.meta.url), "utf8"));
const expected = (id: string) => fx.cases.find((c: any) => c.id === id).expected;

let f: WorkFixture, contractors: ContractorRepository, orders: WorkOrderRepository, rates: SorRepository;

/** A fresh made-up organisation whose client contract prices from the D2 schedule (PLB01, ELE02, tendered −35/1000). */
async function d2Organisation() {
  const p = await contractors.startPractice(randomUUID());
  await seedActiveContractorAgreement(f.admin, p.tenantId);
  const demo = await prepareWorkOrderDemo(f.runtime, p, { siteCount: 1 });
  const sor = await rates.importVersion(p, { version: "sor-version-import.v1", environment: "synthetic_demo", commandId: randomUUID(), scheduleId: randomUUID(),
    reference: "D2 fictional schedule", effectiveFrom: "2026-01-01",
    items: Object.entries(fx.schedule.items).map(([code, item]: [string, any]) => ({ code, description: `Fictional ${code}`, unit: item.unit, rate: { pence: item.ratePence, currency: "GBP" } })) });
  const view = () => contractors.query(p, { version: "contractor-query.v1", tenantId: p.tenantId, resource: "organisation" });
  await contractors.command(p, { version: "contractor-command.v1", environment: "synthetic_demo", commandId: randomUUID(), id: randomUUID(), expectedRevision: (await view()).revision,
    kind: "contract.revise", clientId: demo.clientId, contractId: demo.contractId, rules: referenceApprovalRulesV1,
    document: { version: "client-contract.v1", reference: "FICTIONAL-D2-2026", startsOn: "2026-01-01", endsOn: null, sorVersionIds: [sor.versionId],
      tenderedAdjustment: fx.schedule.adjustment, photoRule: "required", vatCode: "synthetic-unreviewed", exportedNotBilledAlertDays: 30 } });
  return { p, demo };
}
const row = (demo: WorkOrderDemo, name: string, overrides: Record<string, unknown> = {}) => ({
  ...fx.workOrderRowDefaults, clientId: demo.clientId, contractId: demo.contractId, siteRevisionId: demo.siteRevisionIds[0], ...fx.workOrderRows[name], ...overrides });
/** Another made-up order, so a file holding a repeated row is not the earlier file again (which would be a replay). */
const filler = (demo: WorkOrderDemo) => row(demo, "rev1", { workOrderReference: `FICT-WO-${randomUUID().slice(0, 8)}` });
const deliver = (p: AuthenticatedMembership, rows: unknown[], commandId: string = randomUUID()) =>
  orders.importCsv(p, { commandId, name: "d2.csv", kind: "csv", csv: encodeWorkOrderCsv(rows as never) });
const outcomeOf = (result: { rows: { outcome: string; errorCode?: string | null }[] }, index = 0) => { const r = result.rows[index]!; return r.outcome === "rejected" ? r.errorCode : r.outcome; };

async function stored(tenantId: string, reference = fx.workOrderRowDefaults.workOrderReference) {
  const revisions = (await f.admin.query(`SELECT r.id,r.revision,r.status,r.net_total_pence::int net FROM app.work_order_revision r JOIN app.work_order w ON w.tenant_id=r.tenant_id AND w.id=r.work_order_id
    WHERE r.tenant_id=$1 AND w.reference=$2 ORDER BY r.revision`, [tenantId, reference])).rows;
  const lines = (await f.admin.query(`SELECT r.revision,l.client_line_reference ref,l.scope_item_id,l.net_pence::int net FROM app.work_order_line l
    JOIN app.work_order_revision r ON r.tenant_id=l.tenant_id AND r.id=l.revision_id JOIN app.work_order w ON w.tenant_id=l.tenant_id AND w.id=l.work_order_id
    WHERE l.tenant_id=$1 AND w.reference=$2 ORDER BY r.revision,l.position`, [tenantId, reference])).rows;
  const job = (await f.admin.query(`SELECT j.id,j.status state,j.revision FROM app.job j JOIN app.work_order w ON w.tenant_id=j.tenant_id AND w.job_id=j.id WHERE w.tenant_id=$1 AND w.reference=$2`, [tenantId, reference])).rows[0];
  return { revisions, lines, job, linesOf: (revision: number) => lines.filter(l => l.revision === revision) };
}
const auditEvents = async (tenantId: string) => (await f.admin.query("SELECT count(*)::int n FROM app.audit_event WHERE tenant_id=$1", [tenantId])).rows[0].n as number;

beforeAll(async () => {
  f = await createWorkFixture();
  contractors = new ContractorRepository(f.runtime); orders = new WorkOrderRepository(f.runtime); rates = new SorRepository(f.runtime);
}, 240_000);
afterAll(async () => closeWorkFixture(f));

describe("D2 work orders on the stored path", () => {
  it("EO-01 the same delivery repeated: created, then unchanged with a receipt and no audit event; one revision; the same clean file again replays", async () => {
    const e = expected("EO-01"), { p, demo } = await d2Organisation();
    const first = await deliver(p, [row(demo, "rev1")]);
    const auditBefore = await auditEvents(p.tenantId), fill = filler(demo);
    // The filler is created in the same file; its own audit events are counted once, from a delivery of the filler alone.
    const second = await deliver(p, [row(demo, "rev1"), fill]);
    expect([outcomeOf(first), outcomeOf(second)]).toEqual(e.stored.outcomes);
    const fillerOnly = await auditEvents(p.tenantId) - auditBefore;
    const { p: q, demo: d } = await d2Organisation(), before = await auditEvents(q.tenantId);
    await deliver(q, [{ ...fill, clientId: d.clientId, contractId: d.contractId, siteRevisionId: d.siteRevisionIds[0] }]);
    expect(fillerOnly - (await auditEvents(q.tenantId) - before), "audit events written for the repeated row").toBe(e.stored.auditEventsForSecondRow);
    const s = await stored(p.tenantId);
    expect(s.revisions).toHaveLength(e.stored.revisions);
    expect(s.linesOf(1).map(l => l.net)).toEqual(e.pure.lineNetPence);
    expect(s.revisions[0].net).toBe(e.pure.orderNetPence);
    // The same file again after a clean import: replayed from the stored batch, nothing written.
    const tables = async () => (await f.admin.query("SELECT (SELECT count(*) FROM app.import_row_receipt WHERE tenant_id=$1)::int receipts,(SELECT count(*) FROM app.import_batch WHERE tenant_id=$1)::int batches", [p.tenantId])).rows[0];
    const snapshot = await tables(), replay = await deliver(p, [row(demo, "rev1"), fill]);
    expect(replay).toMatchObject({ replayed: true, batchId: second.batchId });
    expect(await tables()).toEqual(snapshot);
  });

  it("EO-02 the same order key with a changed payload: revised, revision 2 appended, revision 1 untouched, scope identities kept; same command id with another file conflicts", async () => {
    const e = expected("EO-02"), { p, demo } = await d2Organisation();
    const first = await deliver(p, [row(demo, "rev1")]), before = await stored(p.tenantId);
    const second = await deliver(p, [row(demo, "rev2")]);
    expect([outcomeOf(first), outcomeOf(second)]).toEqual(e.stored.outcomes);
    const s = await stored(p.tenantId);
    expect(s.revisions).toHaveLength(e.stored.revisions);
    expect(s.revisions[0]).toEqual(before.revisions[0]);
    expect(s.linesOf(1)).toEqual(before.linesOf(1));
    expect(s.linesOf(2).map(l => l.net)).toEqual(e.pure.lineNetPence);
    expect(s.revisions[1].net).toBe(e.pure.orderNetPence);
    for (const ref of e.pure.keptScopeIdentities) expect(s.linesOf(2).find(l => l.ref === ref)!.scope_item_id, ref).toBe(s.linesOf(1).find(l => l.ref === ref)!.scope_item_id);
    const diff = (await f.admin.query("SELECT diff FROM app.work_order_revision WHERE id=$1", [s.revisions[1].id])).rows[0].diff;
    const scopeOf = (ref: string) => s.linesOf(2).find(l => l.ref === ref)!.scope_item_id;
    expect(diff.changed).toEqual(e.pure.changedLines.map(scopeOf));
    await expect(deliver(p, [row(demo, "rev3")], second.commandId)).rejects.toMatchObject({ code: e.stored.sameCommandDifferentFile });
  });

  it("EO-03 a revision before the one it replaces: STALE_REVISION leaves the order alone but records a rejected receipt, the batch and its audit event; arrival order never rolls the order back", async () => {
    const e = expected("EO-03"), { p, demo } = await d2Organisation(), outcomes: unknown[] = [], counts: number[] = [], stale: { batchId: string; before: unknown[] }[] = [];
    for (const name of ["rev1", "rev3", "rev2", "rev3", "rev2"]) {
      // Each delivery carries a filler so a file seen before is processed as rows, not replayed.
      const before = (await stored(p.tenantId)).revisions, result = await deliver(p, [row(demo, name), filler(demo)]);
      outcomes.push(outcomeOf(result));
      if (outcomeOf(result) === "STALE_REVISION") stale.push({ batchId: result.batchId, before });
      counts.push((await stored(p.tenantId)).revisions.length);
    }
    expect(outcomes).toEqual(e.stored.outcomes);
    expect(counts).toEqual(e.stored.revisionsAfterEach);
    const s = await stored(p.tenantId);
    expect(s.revisions.at(-1).net).toBe(e.stored.finalOrderNetPence);
    expect(s.linesOf(3).map(l => l.net)).toEqual(e.pure.rev3LineNetPence);
    // Each refusal is kept, never discarded: a rejected row receipt in a recorded batch with its audit event.
    const records = e.stored.staleRevisionRecords;
    expect(stale).toHaveLength(2);
    for (const { batchId, before } of stale) {
      const receipt = (await f.admin.query("SELECT outcome,error_code FROM app.import_row_receipt WHERE tenant_id=$1 AND batch_id=$2 AND work_order_reference=$3",
        [p.tenantId, batchId, fx.workOrderRowDefaults.workOrderReference])).rows;
      expect(receipt).toEqual([{ outcome: records.rowReceipt.outcome, error_code: records.rowReceipt.errorCode }]);
      expect((await f.admin.query("SELECT count(*)::int n FROM app.import_batch WHERE tenant_id=$1 AND id=$2", [p.tenantId, batchId])).rows[0].n === 1).toBe(records.batchRecorded);
      expect((await f.admin.query("SELECT event_type FROM app.audit_event WHERE tenant_id=$1 AND subject_ref=$2 AND event_type=$3",
        [p.tenantId, batchId, records.auditEvent])).rows).toHaveLength(1);
      // The order itself did not move: the revisions after the refusal still include the ones before it, unchanged.
      expect(records.orderRevisionUnchanged).toBe(true);
      expect((await stored(p.tenantId)).revisions.slice(0, before.length)).toEqual(before);
    }
  });

  it("EO-04 cancellation: revision 2 is cancelled and keeps revision 1's lines and identities; the job stays live; unknown order is ORDER_NOT_FOUND; a missing order is unchanged", async () => {
    const e = expected("EO-04"), { p, demo } = await d2Organisation();
    const first = await deliver(p, [row(demo, "rev1")]), jobBefore = (await stored(p.tenantId)).job;
    const second = await deliver(p, [row(demo, "cancel")]);
    expect([outcomeOf(first), outcomeOf(second)]).toEqual(e.stored.outcomes);
    const s = await stored(p.tenantId);
    expect(s.revisions).toHaveLength(e.stored.revisions);
    expect(s.revisions[1].status).toBe(e.stored.revision2Status);
    expect(e.stored.revision2KeepsLinesAndScopeIdentities).toBe(true);
    expect(s.linesOf(2).map(l => [l.ref, l.scope_item_id, l.net])).toEqual(s.linesOf(1).map(l => [l.ref, l.scope_item_id, l.net]));
    expect(s.job, JSON.stringify([jobBefore, s.job])).toEqual(jobBefore);
    expect(s.job.state).toBe(e.stored.jobState);
    expect(outcomeOf(await deliver(p, [row(demo, "cancel", { workOrderReference: "FICT-WO-UNKNOWN" })]))).toBe(e.stored.cancelUnknownOrder);
    // An order missing from a later file is unchanged: the format has no delete.
    await deliver(p, [filler(demo)]);
    const after = await stored(p.tenantId);
    expect([after.revisions, after.lines, after.job]).toEqual([s.revisions, s.lines, s.job]);
  });
});
