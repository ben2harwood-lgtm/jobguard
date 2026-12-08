import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ExtraApprovalRepository, ExtraCommercialReadRepository, verifiedTenantContextFromMembership, type AuthenticatedMembership } from "../src/index.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { chainWorld, cluster, sleep, submitted, type Cluster } from "./extra-approval-chain-fixtures.js";

// Q15 R1 release test (docs/contracts/extra-claim-export-v1.md section 3). With no scheduler process running, an overdue company step
// shows as overdue in the approval queue and as waiting, with its age, in the work list, and time passing creates no outbound message,
// outcome, receipt or any other row. The chain fixture's company steps wait one minute, so the step falls overdue after 61 seconds.
let c: Cluster;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); }, 240_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

async function session(member: AuthenticatedMembership) {
  const id = randomUUID();
  await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [id, member.tenantId, member.membershipId, member.identityUserId, digestOf(id)]);
  return { id, ctx: verifiedTenantContextFromMembership(member, { kind: "contractor_practice", credential: id }) };
}

// Row counts of every table that carries a tenant_id, for this tenant: any row written by time alone (an outbox message, an outcome,
// a step fact, an escalation, a receipt, an audit event, a job) shows up as a changed count.
async function tenantRows(tenant: string): Promise<Record<string, number>> {
  const tables = (await c.admin.query<{ s: string; t: string }>(`SELECT c.table_schema s,c.table_name t FROM information_schema.columns c
    JOIN information_schema.tables t ON(t.table_schema,t.table_name)=(c.table_schema,c.table_name)
    WHERE c.column_name='tenant_id' AND t.table_type='BASE TABLE' AND c.table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2`)).rows;
  const counts: Record<string, number> = {};
  for (const { s, t } of tables) {
    counts[`${s}.${t}`] = Number((await c.admin.query(`SELECT count(*) n FROM "${s}"."${t}" WHERE tenant_id=$1`, [tenant])).rows[0].n);
  }
  return counts;
}

it("Q15 R1: with no scheduler, an overdue company step reads as overdue and waiting with its age, and time alone writes nothing", async () => {
  const w = await chainWorld(c), s = await submitted(c, w, 40000);
  const supervisor = w.members.supervisor.member, sup = await session(supervisor), ctx = await w.ctx;
  const queue = async () => (await new ExtraApprovalRepository(c.runtime).queue(await testActorContext(c.admin, ctx, supervisor), supervisor.membershipId)).filter(r => r.request_id === s.requestId);
  const item = async () => (await new ExtraCommercialReadRepository(c.runtime).workList(sup.ctx, sup.id, { version: "extra-work-list-query.v1" }))
    .items.find(i => i.extraId === s.extraId);

  // Before the wait runs out: due, not overdue.
  expect(await queue()).toEqual([expect.objectContaining({ step_index: 0, step_role: "supervisor", escalated: false, overdue: false })]);
  const fresh = await item();
  expect(fresh).toMatchObject({ state: "waiting_for_contractor_approval", ownerRoles: ["supervisor"], nextAction: "approve_or_reject" });
  expect(fresh!.ageSeconds).toBeLessThan(60);

  const before = await tenantRows(w.p.tenantId);
  expect(Object.keys(before).length).toBeGreaterThan(20);
  const lastAudit = Number((await c.admin.query("SELECT coalesce(max(sequence),0) n FROM app.audit_event WHERE tenant_id=$1", [w.p.tenantId])).rows[0].n);
  await sleep(61_000);
  // Time alone wrote nothing: no outbound message, outcome, step, escalation, receipt or audit row.
  expect(await tenantRows(w.p.tenantId)).toEqual(before);

  // Overdue is derived on read, with no scheduler having run.
  expect(await queue()).toEqual([expect.objectContaining({ step_index: 0, step_role: "supervisor", escalated: false, overdue: true })]);
  const late = await item();
  expect(late).toMatchObject({ state: "waiting_for_contractor_approval", ownerRoles: ["supervisor"], nextAction: "approve_or_reject", stateSince: fresh!.stateSince });
  expect(late!.ageSeconds).toBeGreaterThanOrEqual(60);

  // Reading it wrote no commercial row either. The only rows the reads may add are the test harness's own request binding for the
  // queue caller's actor context (testActorContext); no audit event, outcome, step, escalation or outbound message.
  const after = await tenantRows(w.p.tenantId);
  const changed = Object.keys(after).filter(k => after[k] !== before[k]);
  expect(changed.filter(k => !["app.audit_event", "control_plane.request_binding"].includes(k))).toEqual([]);
  // #1267 LATER: the reads add no audit row at all; only the harness's request binding may change.
  expect(changed.filter(k => k !== "control_plane.request_binding")).toEqual([]);
  const other = async (role: "commercial_manager" | "surveyor") => { const m = w.members[role].member;
    return (await new ExtraApprovalRepository(c.runtime).queue(await testActorContext(c.admin, ctx, m), m.membershipId)).filter(r => r.request_id === s.requestId); };
  // No escalation was recorded, so the escalation role and the alternate role are not offered the overdue step.
  expect({ cm: await other("commercial_manager"), surveyor: await other("surveyor") }).toEqual({ cm: [], surveyor: [] });
  for (const t of ["app.extra_approval_outcome", "app.extra_approval_step_fact", "app.extra_escalation_fact"]) {
    expect((await c.admin.query(`SELECT 1 FROM ${t} WHERE tenant_id=$1 AND request_id=$2`, [w.p.tenantId, s.requestId])).rows, t).toEqual([]);
  }
}, 240_000);
