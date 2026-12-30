import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { northsideSettings } from "./northside-settings.js";
import { registerNorthsideRun } from "./northside-run.js";
import { ContractorRepository } from "./contractor-repository.js";
import { WorkOrderRepository } from "./work-order-repository.js";
import { addBranchClient, demoFile, demoRow, prepareWorkOrderDemo, type WorkOrderDemo } from "./work-order-fixtures.js";
import { withTenant, type AuthenticatedMembership, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * ENT-11a: the generated fictional contractor "Northside Property Services".
 * Everything is made THROUGH the merged commands (organisation commands, work-order import); no table is written directly.
 * Practice data only: every address ends in .invalid and nothing is ever sent. The numbers below are the TARGETS of the generator;
 * every figure the screens show is read back from the rows this seed created (see northsideFacts).
 */
export const northsideName = "Northside Property Services";
export const northsideTargets = { clients: 3, operatives: 40, ordersPerMonth: 2000, month: "2026-10" } as const;
/** DEMO SETTINGS only; immutable per-run snapshots are stored before seeding. */
export const northsideRules = northsideSettings.rules;

export type NorthsideSeed = {
  companyName: string; clientIds: string[]; journey: { clientId: string; jobId: string; orderReference: string; operativeMembershipId: string };
  financeMembershipId: string; surveyorMembershipId: string; supervisorMembershipId: string; clientApproverMembershipId: string; clientApproverEmail: string;
};

const pad = (n: number, width = 4) => String(n).padStart(width, "0");
const addDays = (iso: string, days: number) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

/** Idempotent per organisation (one tenant-level transaction lock): a second call returns the stored seed and writes nothing. */
export async function seedNorthsideDemo(pool: Pool, owner: AuthenticatedMembership, context: VerifiedTenantContext): Promise<NorthsideSeed> {
  const lock = await pool.connect();
  let failed = false;
  let discard = false;
  try {
    // Keep this coordinator connection pinned under transaction-mode pooling.
    // Business commands retain their separate transactions on the existing pool.
    await lock.query("BEGIN");
    await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1,57))", [owner.tenantId]);
    const contractors = new ContractorRepository(pool), orders = new WorkOrderRepository(pool);
    const view = () => contractors.query(owner, { version: "contractor-query.v1", tenantId: owner.tenantId, resource: "organisation" });
    const command = async (fields: Record<string, unknown>) => contractors.command(owner, { version: "contractor-command.v1", environment: "synthetic_demo", commandId: randomUUID(), id: randomUUID(), expectedRevision: (await view()).revision, ...fields });
    const before = await view();
    await registerNorthsideRun(pool, owner, context);
    const financeMembershipId = before.members.find(m => m.email === "finance@northside-fictional.invalid")?.membership_id
      ?? (await command({ kind: "member.invite", role: "finance", email: "finance@northside-fictional.invalid", scope: { kind: "tenant", id: owner.tenantId }, clientId: null, contractId: null })).id;
    // Read-only job/dashboard access lets finance follow the work order without approval authority.
    if (!before.grants.some(g => g.membership_id === financeMembershipId && g.role === "read_only" && g.scope_kind === "tenant" && g.scope_id === owner.tenantId && !g.revoked))
      await command({ kind: "grant.create", membershipId: financeMembershipId, role: "read_only", scope: { kind: "tenant", id: owner.tenantId }, contractId: null });
    if (before.units.some(u => u.name === northsideName)) return await storedSeed(pool, owner, context);

    // Clients 1..3, each with its own branch, team and contract (client 1 is the standard demo organisation; 2 and 3 are added by the merged helper).
    const region = (await command({ kind: "unit.create", unitKind: "region", parentId: owner.tenantId, name: northsideName })).id;
    const first = await prepareWorkOrderDemo(pool, owner, { siteCount: 12 });
    const second = await addBranchClient(pool, owner, first, "Elm", region);
    const third = await addBranchClient(pool, owner, second, "Birch", region);
    const demos: WorkOrderDemo[] = [first, second, third];

    // Northside's own approval rules replace the reference rules on every contract BEFORE any order is imported (an order binds the contract version current at import).
    for (const demo of demos) {
      const contracts = await contractors.query(owner, { version: "contractor-query.v1", tenantId: owner.tenantId, resource: "contracts" });
      const document = contracts.contracts.filter(c => c.client_id === demo.clientId).at(-1)!.document as Record<string, unknown>;
      await command({ kind: "contract.revise", clientId: demo.clientId, contractId: demo.contractId, document: { ...document, reference: `${String(document.reference).slice(0, 60)}-NS` }, rules: northsideRules });
    }

    // People: a supervisor and a surveyor (client 1), a client approver (client 1), and 40 operatives over the three teams (the demo operative is the first).
    const supervisorMembershipId = (await command({ kind: "member.invite", role: "supervisor", email: "supervisor@northside-fictional.invalid", scope: { kind: "team", id: first.teamId }, clientId: null, contractId: null })).id as string;
    const surveyorMembershipId = (await command({ kind: "member.invite", role: "surveyor", email: "surveyor@northside-fictional.invalid", scope: { kind: "branch", id: first.branchId }, clientId: null, contractId: null })).id as string;
    const clientApproverEmail = "client.approver@northside-fictional.invalid";
    const clientApproverMembershipId = (await command({ kind: "member.invite", role: "client_approver", email: clientApproverEmail, scope: { kind: "client", id: first.clientId }, clientId: first.clientId, contractId: first.contractId })).id as string;
    const teamOperatives: string[][] = [[first.operativeMembershipId], [], []];
    for (let i = 2; i <= northsideTargets.operatives; i++) {
      const team = (i - 1) % 3;
      teamOperatives[team]!.push((await command({ kind: "member.invite", role: "operative", email: `operative${pad(i, 2)}@northside-fictional.invalid`, scope: { kind: "team", id: demos[team]!.teamId }, clientId: null, contractId: null })).id as string);
    }

    // 2,000 orders in October 2026 (800 / 700 / 500), imported in files of 100 rows through the merged work-order import.
    const split = [800, 700, 500];
    const rows: Record<string, unknown>[] = [];
    demos.forEach((demo, c) => {
      for (let k = 1; k <= split[c]!; k++) {
        const issuedOn = `${northsideTargets.month}-${pad(((k - 1) % 28) + 1, 2)}`;
        rows.push(demoRow(demo, k + c * 1000, { workOrderReference: `NS-${c + 1}-${pad(k)}`, issuedOn, dueOn: addDays(issuedOn, 14), assignedMembershipIds: [teamOperatives[c]![(k - 1) % teamOperatives[c]!.length]!] }));
      }
    });
    for (let at = 0; at < rows.length; at += 100) {
      const result = await orders.importCsv(owner, { commandId: randomUUID(), name: `northside-${pad(at / 100, 3)}.csv`, kind: "generated", csv: demoFile(rows.slice(at, at + 100)) });
      if (result.counts.rejected !== 0) throw new Error(`The generated Northside orders were refused: ${JSON.stringify(result).slice(0, 600)}`);
    }
    return await storedSeed(pool, owner, context);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // This transaction owns only the coordinator lock, so rollback also handles
    // early returns and acquisition failures without changing partial seed writes.
    try {
      await lock.query("ROLLBACK");
    } catch (error) {
      discard = true;
      if (!failed) throw error;
    } finally {
      lock.release(discard);
    }
  }
}

async function storedSeed(pool: Pool, owner: AuthenticatedMembership, context: VerifiedTenantContext): Promise<NorthsideSeed> {
  return withTenant(pool, context, async db => {
    const q = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.$client.query<T>(sql, [owner.tenantId, ...args])).rows;
    const clients = await q<{ id: string }>("SELECT id FROM app.client_organisation WHERE tenant_id=$1 ORDER BY name,id");
    const person = async (email: string) => (await q<{ membership_id: string }>("SELECT membership_id FROM app.contractor_member WHERE tenant_id=$1 AND email=$2", [email]))[0]!.membership_id;
    const journey = (await q<{ job_id: string; client_id: string; reference: string; membership_id: string }>(
      `SELECT w.job_id,w.client_id,w.reference,a.membership_id FROM app.work_order w JOIN app.job_assignment a ON(a.tenant_id,a.job_id)=(w.tenant_id,w.job_id)
       JOIN app.contractor_member m ON(m.tenant_id,m.membership_id)=(a.tenant_id,a.membership_id) WHERE w.tenant_id=$1 AND w.reference='NS-1-0001' AND m.email='demo.operative@fictional.invalid' LIMIT 1`))[0];
    if (!journey) throw new Error("The generated Northside organisation is incomplete");
    return { companyName: northsideName, clientIds: clients.map(c => c.id), journey: { clientId: journey.client_id, jobId: journey.job_id, orderReference: journey.reference, operativeMembershipId: journey.membership_id },
      financeMembershipId: await person("finance@northside-fictional.invalid"),
      supervisorMembershipId: await person("supervisor@northside-fictional.invalid"), surveyorMembershipId: await person("surveyor@northside-fictional.invalid"),
      clientApproverMembershipId: await person("client.approver@northside-fictional.invalid"), clientApproverEmail: "client.approver@northside-fictional.invalid" };
  });
}

export type NorthsideFacts = { companyName: string | null; clients: number; operatives: number; ordersThisMonth: number; orderValuePence: number; extras: number };
/** Every figure on the demo screens: counted from the seeded rows, never typed in. */
export async function northsideFacts(pool: Pool, member: AuthenticatedMembership, context: VerifiedTenantContext): Promise<NorthsideFacts> {
  if (await northsideRole(pool, member, context) !== "owner") throw new Error("PERMISSION_DENIED");
  return withTenant(pool, context, async db => {
    if (!(await db.$client.query<{ allowed: boolean }>("SELECT app.contractor_allowed($1,'organisation.manage',$2) allowed", [member.membershipId, member.tenantId])).rows[0]?.allowed) throw new Error("PERMISSION_DENIED");
    const one = async (sql: string) => (await db.$client.query<Record<string, string | null>>(sql, [member.tenantId])).rows[0]!;
    const company = (await one("SELECT (SELECT name FROM app.org_unit WHERE tenant_id=$1 AND kind='region' AND name='Northside Property Services' LIMIT 1) v")).v;
    const clients = (await one("SELECT count(*)::text v FROM app.client_organisation WHERE tenant_id=$1")).v;
    const operatives = (await one("SELECT count(*)::text v FROM app.membership m WHERE m.tenant_id=$1 AND m.role='operative' AND m.revoked_at IS NULL")).v;
    const month = await one(`SELECT count(*)::text n,coalesce(sum(r.net_total_pence),0)::text v FROM app.work_order_current c JOIN app.work_order_revision r ON(r.tenant_id,r.id)=(c.tenant_id,c.revision_id)
      WHERE c.tenant_id=$1 AND r.status='ordered' AND r.issued_on>='2026-10-01' AND r.issued_on<'2026-11-01'`);
    const extras = (await one("SELECT count(*)::text v FROM app.extra_origin WHERE tenant_id=$1")).v;
    return { companyName: company ?? null, clients: Number(clients), operatives: Number(operatives), ordersThisMonth: Number(month.n), orderValuePence: Number(month.v), extras: Number(extras) };
  });
}

export type NorthsideExtra = {
  extraId: string; jobId: string; orderReference: string; description: string; note: string; state: string; loggedAt: string;
  hasPhoto: boolean; residentConfirmed: boolean; quotedPence: number | null; netPence: number | null; requestId: string | null; revisionHash: string | null;
  steps: Array<{ index: number; role: string; done: boolean }>; nextStepIndex: number | null; nextStepRole: string | null; clientRequired: boolean;
  linkIssued: boolean; linkClosed: string | null; outcome: string | null; clientApproverMembershipId: string | null; clientApproverEmail: string | null;
  /** EP-CC-S2a: the extra's current priced binding, the order's current revision (the one this screen shows), and the entitlement outcome valid for both, if any. */
  bindingId: string | null; workOrderRevisionId: string | null; entitlement: string | null;
  /** The number of the extra's latest entitlement decision (0 for none), which a decision must name. */
  decisionNumber: number | null;
  /** What the decision is about (surveyor only): the order's current revision number and lines, what the latest price claims, and whether the order
   * has changed since that price was worked out (the order_revised flag). Null for other roles. */
  orderRevision: number | null; orderLines: Array<{ code: string; quantity: string }> | null;
  claim: { sorCode: string | null; claimedQuantity: string | null } | null; orderChangedSincePrice: boolean | null;
  /** #1158: the price would come out different against the current order (app.xa_entitlement_needs_reprice), so it is held until corrected. Surveyor only. */
  needsReprice: boolean | null;
  /** #1158: the current order line the latest price is measured against (its correction's measurement, or its capture-time excess line), while the
   * current order still has it; null when the price is measured against every line with its code. A correction keeps this line when the code is the
   * same, so the screen tells the surveyor to measure that line only. Surveyor only. */
  measuredLine: { code: string; quantity: string; reference: string | null; position: number } | null;
};
export async function northsideRole(pool: Pool, member: AuthenticatedMembership, context: VerifiedTenantContext): Promise<string | null> {
  return withTenant(pool, context, async db => (await db.$client.query<{ role: string }>("SELECT role FROM app.membership WHERE tenant_id=$1 AND id=$2 AND app.contractor_member_active(id)", [member.tenantId, member.membershipId])).rows[0]?.role ?? null);
}
/**
 * The extras this member may see, read from the rows. Operatives see what they raised on jobs still assigned to them; surveyors, supervisors and commercial managers see the jobs
 * their grants cover (the merged grant check); the owner/admin must hold current organisation-management scope; a client approver sees only extras with an open link issued to them.
 */
export async function northsideExtras(pool: Pool, member: AuthenticatedMembership, role: string, context: VerifiedTenantContext): Promise<NorthsideExtra[]> {
  if (await northsideRole(pool, member, context) !== role) return [];
  return withTenant(pool, context, async db => {
    const visible = role === "owner" || role === "admin" ? "app.contractor_allowed($2,'organisation.manage',w.client_id,w.contract_id)"
      : role === "operative" ? "o.raising_membership_id=$2 AND app.contractor_job_assigned($2,o.job_id)"
      : role === "client_approver" ? "app.contractor_allowed($2,'contract.read',w.client_id,w.contract_id) AND EXISTS(SELECT 1 FROM app.contractor_member cm WHERE cm.tenant_id=o.tenant_id AND cm.membership_id=$2 AND cm.client_id=w.client_id) AND EXISTS(SELECT 1 FROM app.extra_client_link k WHERE k.tenant_id=o.tenant_id AND k.request_id=q.id AND k.variation_id=o.variation_id AND k.approver_membership_id=$2 AND k.expires_at>clock_timestamp() AND NOT EXISTS(SELECT 1 FROM app.extra_client_link_closure c WHERE(c.tenant_id,c.link_id)=(k.tenant_id,k.id)))"
      : "app.xa_covers($2,ARRAY[$3::text],o.job_id,'job.read') IS NOT NULL";
    const rows = (await db.$client.query(`
      SELECT o.variation_id,o.job_id,w.reference,v.description,v.capture_text,o.evidence_id IS NOT NULL has_photo,o.resident_confirmation_evidence_id IS NOT NULL confirmed,
        (SELECT e.kind FROM app.extra_event e
 WHERE(e.tenant_id,e.job_id,e.variation_id)=(o.tenant_id,o.job_id,o.variation_id)
 AND (e.kind<>'duplicate' OR NOT EXISTS(
  SELECT 1 FROM app.extra_duplicate_link l
  JOIN app.extra_duplicate_link u ON(u.tenant_id,u.job_id,u.reverses_link_id)=(l.tenant_id,l.job_id,l.id) AND u.kind='unlink'
  WHERE(l.tenant_id,l.job_id,l.duplicate_id,l.command_id)=(e.tenant_id,e.job_id,e.variation_id,e.command_id) AND l.kind='link'
 ))
 ORDER BY e.sequence DESC LIMIT 1) state,
        (SELECT CASE b.source_kind WHEN 'server_sor' THEN s.net_pence::text ELSE r.signed_delta_pence::text END
          FROM app.extra_approval_revision_binding b
          LEFT JOIN app.extra_sor_revision s ON(s.tenant_id,s.job_id,s.variation_id,s.id)=(b.tenant_id,b.job_id,b.variation_id,b.sor_revision_id)
          LEFT JOIN app.variation_revision r ON(r.tenant_id,r.job_id,r.variation_id,r.id)=(b.tenant_id,b.job_id,b.variation_id,b.variation_revision_id)
          WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id ORDER BY b.logical_revision DESC LIMIT 1) quoted,
        (SELECT b.id FROM app.extra_approval_revision_binding b WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id ORDER BY b.logical_revision DESC LIMIT 1) binding_id,
        (SELECT cur.revision_id FROM app.work_order_current cur WHERE(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)) order_revision_id,
        (SELECT r.revision FROM app.work_order_current cur JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id,r.id)=(cur.tenant_id,cur.work_order_id,cur.revision_id)
          WHERE(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)) order_revision_no,
        (SELECT coalesce(json_agg(json_build_object('code',l.sor_code,'quantity',l.quantity) ORDER BY l.position),'[]'::json) FROM app.work_order_current cur
          JOIN app.work_order_line l ON l.tenant_id=cur.tenant_id AND l.revision_id=cur.revision_id WHERE(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)) order_lines,
        (SELECT json_build_object('sorCode',coalesce(p.sor_code,s.sor_code),'claimedQuantity',coalesce(p.claimed_quantity,s.claimed_quantity),'pricedAgainst',coalesce(p.work_order_revision_id,s.work_order_revision_id))
          FROM app.extra_approval_revision_binding b
          LEFT JOIN app.extra_pricing_basis p ON(p.tenant_id,p.job_id,p.variation_id,p.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id) AND p.basis_version='extra-pricing-basis.v2'
          LEFT JOIN app.extra_sor_revision s ON b.source_kind='server_sor' AND(s.tenant_id,s.job_id,s.id)=(b.tenant_id,b.job_id,b.sor_revision_id)
          WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id ORDER BY b.logical_revision DESC LIMIT 1) price_context,
        ${role === "surveyor" ? `(SELECT json_build_object('code',l.sor_code,'quantity',l.quantity,'reference',l.client_line_reference,'position',l.position)
          FROM app.extra_approval_revision_binding b
          LEFT JOIN app.extra_sor_revision s ON b.source_kind='server_sor' AND(s.tenant_id,s.job_id,s.id)=(b.tenant_id,b.job_id,b.sor_revision_id)
          JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)
          JOIN app.work_order_line l ON l.tenant_id=cur.tenant_id AND l.revision_id=cur.revision_id
           AND l.scope_item_id=coalesce((SELECT m.scope_item_id FROM app.extra_price_measurement m WHERE(m.tenant_id,m.binding_id)=(b.tenant_id,b.id)),s.excess_of_scope_item_id)
          WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id
           AND b.logical_revision=(SELECT max(x.logical_revision) FROM app.extra_approval_revision_binding x WHERE(x.tenant_id,x.job_id,x.variation_id)=(o.tenant_id,o.job_id,o.variation_id)))` : "NULL::json"} measured_line,
        ${role === "surveyor" ? `(SELECT app.xa_entitlement_needs_reprice(b.tenant_id,b.job_id,b.variation_id,b.id) FROM app.extra_approval_revision_binding b
          WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id ORDER BY b.logical_revision DESC LIMIT 1)` : "NULL::boolean"} needs_reprice,
        (SELECT coalesce(max(d.decision_number),0) FROM app.extra_entitlement_decision d WHERE(d.tenant_id,d.job_id,d.variation_id)=(o.tenant_id,o.job_id,o.variation_id)) decision_number,
        (SELECT d.outcome FROM app.extra_approval_revision_binding b
          JOIN app.extra_entitlement_decision d ON(d.tenant_id,d.job_id,d.variation_id,d.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id)
          JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(d.tenant_id,d.work_order_id) AND cur.revision_id=d.work_order_revision_id
          WHERE b.tenant_id=o.tenant_id AND b.job_id=o.job_id AND b.variation_id=o.variation_id
            AND b.logical_revision=(SELECT max(x.logical_revision) FROM app.extra_approval_revision_binding x WHERE (x.tenant_id,x.job_id,x.variation_id)=(o.tenant_id,o.job_id,o.variation_id))
          ORDER BY d.decision_number DESC LIMIT 1) entitlement,
        o.server_recorded_at,q.id request_id,q.net_pence::text net,q.revision_hash,q.requirement,
        (SELECT coalesce(array_agg(f.step_index ORDER BY f.step_index),'{}') FROM app.extra_approval_step_fact f WHERE f.tenant_id=q.tenant_id AND f.request_id=q.id) done,
        EXISTS(SELECT 1 FROM app.extra_client_link k WHERE k.tenant_id=q.tenant_id AND k.request_id=q.id) link_issued,
        (SELECT c.kind FROM app.extra_client_link k JOIN app.extra_client_link_closure c ON(c.tenant_id,c.link_id)=(k.tenant_id,k.id) WHERE k.tenant_id=q.tenant_id AND k.request_id=q.id ORDER BY k.server_recorded_at DESC LIMIT 1) link_closed,
        (SELECT out.kind FROM app.extra_approval_outcome out WHERE out.tenant_id=q.tenant_id AND out.request_id=q.id) outcome,
        (SELECT cm.membership_id FROM app.contractor_member cm JOIN app.work_order wo ON(wo.tenant_id,wo.client_id)=(cm.tenant_id,cm.client_id) WHERE cm.tenant_id=o.tenant_id AND wo.job_id=o.job_id AND cm.membership_id IN(SELECT membership_id FROM app.membership WHERE tenant_id=o.tenant_id AND role='client_approver' AND revoked_at IS NULL) ORDER BY cm.membership_id LIMIT 1) client_member,
        (SELECT cm.email FROM app.contractor_member cm JOIN app.work_order wo ON(wo.tenant_id,wo.client_id)=(cm.tenant_id,cm.client_id) WHERE cm.tenant_id=o.tenant_id AND wo.job_id=o.job_id AND cm.membership_id IN(SELECT membership_id FROM app.membership WHERE tenant_id=o.tenant_id AND role='client_approver' AND revoked_at IS NULL) ORDER BY cm.membership_id LIMIT 1) client_email
      FROM app.extra_origin o JOIN app.variation v ON(v.tenant_id,v.job_id,v.id)=(o.tenant_id,o.job_id,o.variation_id)
      JOIN app.work_order w ON(w.tenant_id,w.job_id)=(o.tenant_id,o.job_id)
      LEFT JOIN LATERAL (SELECT * FROM app.extra_approval_request r WHERE r.tenant_id=o.tenant_id AND r.variation_id=o.variation_id ORDER BY r.request_revision DESC LIMIT 1) q ON true
      WHERE o.tenant_id=$1 AND o.job_track='contractor' AND o.provenance='command' AND ${visible}
      ORDER BY o.server_recorded_at,o.variation_id`, ["operative", "client_approver", "owner", "admin"].includes(role) ? [member.tenantId, member.membershipId] : [member.tenantId, member.membershipId, role])).rows;
    return rows.map((r): NorthsideExtra => {
      const steps = ((r.requirement?.steps ?? []) as Array<{ index: number; role: string }>).map(s => ({ index: s.index, role: s.role, done: ((r.done ?? []) as number[]).includes(s.index) }));
      const next = r.outcome ? undefined : steps.find(s => !s.done);
      return { extraId: r.variation_id, jobId: r.job_id, orderReference: r.reference, description: r.description, note: r.capture_text, state: r.state, loggedAt: new Date(r.server_recorded_at).toISOString(),
        hasPhoto: r.has_photo, residentConfirmed: r.confirmed, 
        // An operative never receives a price (DB-E16).
        quotedPence: role === "operative" || r.quoted === null || r.quoted === undefined ? null : Number(r.quoted), netPence: role === "operative" || r.net === null || r.net === undefined ? null : Number(r.net), requestId: r.request_id ?? null, revisionHash: r.revision_hash ?? null,
        steps, nextStepIndex: next?.index ?? null, nextStepRole: next?.role ?? null, clientRequired: steps.some(s => s.role === "client_approver"),
        linkIssued: !!r.link_issued, linkClosed: r.link_closed ?? null, outcome: r.outcome ?? null, clientApproverMembershipId: r.client_member ?? null, clientApproverEmail: r.client_email ?? null,
        // The entitlement step is the covered surveyor's: other roles (operative, client approver, supervisor, ...) never receive its fields.
        ...(role === "surveyor" ? { bindingId: r.binding_id ?? null, workOrderRevisionId: r.order_revision_id ?? null, entitlement: r.entitlement ?? null, decisionNumber: Number(r.decision_number ?? 0),
            orderRevision: r.order_revision_no === null || r.order_revision_no === undefined ? null : Number(r.order_revision_no), orderLines: r.order_lines ?? [],
            claim: r.price_context ? { sorCode: r.price_context.sorCode ?? null, claimedQuantity: r.price_context.claimedQuantity ?? null } : null,
            orderChangedSincePrice: r.price_context?.pricedAgainst ? r.price_context.pricedAgainst !== r.order_revision_id : false, needsReprice: r.needs_reprice === true, measuredLine: r.measured_line ?? null }
          : { bindingId: null, workOrderRevisionId: null, entitlement: null, decisionNumber: null, orderRevision: null, orderLines: null, claim: null, orderChangedSincePrice: null, needsReprice: null, measuredLine: null }) };
    });
  });
}
export type NorthsideRate = { code: string; description: string; unit: string; ratePence: number };
/** The seeded rate card of the job's order (the schedule version the order was imported against). */
export async function northsideRateCard(pool: Pool, member: AuthenticatedMembership, jobId: string, context: VerifiedTenantContext): Promise<NorthsideRate[]> {
  return withTenant(pool, context, async db => (await db.$client.query<{ code: string; description: string; unit: string; rate_pence: string }>(
    `SELECT i.code,i.description,i.unit,i.rate_pence::text FROM app.work_order w JOIN app.work_order_current c ON(c.tenant_id,c.work_order_id)=(w.tenant_id,w.id)
     JOIN app.work_order_revision r ON(r.tenant_id,r.id)=(c.tenant_id,c.revision_id) JOIN app.sor_item i ON(i.tenant_id,i.version_id)=(r.tenant_id,r.sor_version_id)
     WHERE w.tenant_id=$1 AND w.job_id=$2 AND app.xa_covers($3,ARRAY['surveyor']::text[],w.job_id,'extra.price') IS NOT NULL ORDER BY i.code`, [member.tenantId, jobId, member.membershipId])).rows.map(r => ({ code: r.code, description: r.description, unit: r.unit, ratePence: Number(r.rate_pence) })));
}
