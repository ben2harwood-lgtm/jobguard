import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import {
  ExtraCommercialReadError, extraUnreadableItemV1, askedAgainstApprovedSummary, claimExportCanonicalJson, extraClaimExportV1, askedAgainstApprovedV1, classifyExtraWork, extraClaimRecordV1, extraCommercialReadAllowed,
  extraEntitlementContextV1, extraWorkListQueryV1, extraWorkListV1, extraClaimSearchQueryV1, extraClaimSearchV1, notDisclosed, notRecorded, addExactPence, compareExactPence, exactPence, parseExactPence,
  serializeExactPence, type ExactPence, type ExtraCommercialRead, type ExtraWorkInput,
} from "@jobguard/core";
import { withTenant, InvalidTenantContextError, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { RequestBindingRefusedError } from "./request-binding-error.js";
import { sha256Hex } from "./work-order-repository.js";
import { appendAuditBatch } from "./audit.js";

/**
 * EP-CC-R1: four read-only commercial reads over contractor extras. Authority comes only from the persisted session through
 * app.cr_read_scope (migration 0786): the actor, its role and the contractor jobs its current grants cover. Rows are then read
 * as the runtime role under tenant RLS, always restricted to that job set. Nothing here writes, audits or claims a receipt.
 * Resident contact, capture text, client recipients and the internal rationale are never selected.
 */
const uuid = z.guid();
type Row = Record<string, unknown>;
type Scope = { membershipId: string; role: string; feeReader: boolean; jobs: { jobId: string; teamId: string | null; duplicateGroups: { groupId: string; extras: { extraId: string; description: string }[] }[] }[] };
const scopeV1 = z.object({ version: z.literal("extra-commercial-read-scope.v1"), membershipId: uuid, role: z.string(), feeReader: z.boolean(),
  jobs: z.array(z.object({ jobId: uuid, teamId: uuid.nullable(), duplicateGroups: z.array(z.object({ groupId: uuid,
    extras: z.array(z.object({ extraId: uuid, canonicalId: uuid.optional(), description: z.string() }).loose()) }).strict()) }).strict()) }).strict();
const iso = (value: unknown) => (value as Date).toISOString();
const lc = (value: string) => value.toLowerCase();
const num = (value: unknown) => value === null || value === undefined ? null : Number(value);
const maxDate = (dates: (Date | null | undefined)[]) => dates.filter((d): d is Date => d instanceof Date).reduce((a, b) => (b > a ? b : a), new Date(0));

function failure(error: unknown): never {
  if (error instanceof ExtraCommercialReadError || error instanceof InvalidTenantContextError) throw error;
  if (error instanceof RequestBindingRefusedError) throw new ExtraCommercialReadError("PERMISSION_DENIED");
  const e = error as { code?: string; message?: string };
  if (e.message === "MODE_FORBIDDEN") throw new ExtraCommercialReadError("MODE_FORBIDDEN");
  if (e.message === "NOT_FOUND" || e.code === "P0002") throw new ExtraCommercialReadError("NOT_FOUND");
  if (e.code === "42501") throw new ExtraCommercialReadError("PERMISSION_DENIED");
  if (e.code === "22P02") throw new ExtraCommercialReadError("INVALID_QUERY");
  throw new ExtraCommercialReadError("DATABASE_UNAVAILABLE", { cause: error });
}

type Facts = Awaited<ReturnType<typeof loadFacts>>;
type Extra = Facts["extras"][number];


/**
 * Every row needed by any of the four reads, for the given covered jobs (and optionally one extra), in ONE statement.
 * withTenant runs READ COMMITTED (the plan-entitlement and worker-switch guards require it), where each statement takes
 * its own snapshot; a writer committing between two SELECTs (a final approval after the events were read, an export
 * after the lifecycle) could otherwise pair facts that never coexisted. One statement is one snapshot.
 * Rows travel as jsonb: timestamps are revived to Date below, exact rationals and adjustments are cast to text.
 */
const FACT_SETS: readonly (readonly [name: string, sql: string, order: string])[] = [
  ["extras", `SELECT v.id extra_id,v.job_id,v.description,v.sor_code,v.sor_version_id,o.kind origin_kind,o.server_recorded_at raised_at,o.raising_membership_id,
     o.site_visit_id,o.evidence_id,o.resident_confirmation_evidence_id,o.work_order_revision_id origin_revision_id,
     w.id work_order_id,w.reference order_reference,w.contract_id,w.contract_version_id,cur.revision_id current_revision_id
    FROM app.variation v JOIN app.extra_origin o ON(o.tenant_id,o.job_id,o.variation_id)=(v.tenant_id,v.job_id,v.id)
    JOIN app.work_order w ON(w.tenant_id,w.job_id)=(v.tenant_id,v.job_id)
    LEFT JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)
    WHERE v.tenant_id=$1 AND v.job_id=ANY($2::uuid[]) AND v.job_track='contractor' AND ($3::uuid IS NULL OR v.id=$3)`, "t.raised_at,t.extra_id"],
  // superseded mirrors app.xa_latest_kind (0622): only the duplicate event written by a link that was later reversed by an
  // unlink stops counting toward the effective state. The event itself stays in the history.
  ["events", `SELECT e.variation_id,e.kind,e.sequence,e.reason_code,e.server_recorded_at,
     (e.kind='duplicate' AND EXISTS(SELECT 1 FROM app.extra_duplicate_link l
       JOIN app.extra_duplicate_link u ON(u.tenant_id,u.job_id,u.reverses_link_id)=(l.tenant_id,l.job_id,l.id) AND u.kind='unlink'
       WHERE(l.tenant_id,l.job_id,l.duplicate_id,l.command_id)=(e.tenant_id,e.job_id,e.variation_id,e.command_id) AND l.kind='link')) superseded
    FROM app.extra_event e WHERE e.tenant_id=$1 AND e.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR e.variation_id=$3)`, "t.variation_id,t.sequence"],
  ["sor", `SELECT s.id,s.variation_id,s.coverage,s.sor_code,s.unit,s.instructed_quantity,s.claimed_quantity,s.quantity,s.net_pence,
     s.adjustment_numerator::text adjustment_numerator,s.adjustment_denominator::text adjustment_denominator FROM app.extra_sor_revision s
    WHERE s.tenant_id=$1 AND s.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR s.variation_id=$3)`, "t.variation_id,t.id"],
  ["bindings", `SELECT b.variation_id,b.id,b.logical_revision,b.source_kind,b.sor_revision_id,b.actor_membership_id,b.server_recorded_at,
     coalesce(s.net_pence,r.signed_delta_pence) net_pence,coalesce(v2.server_recorded_at,p.server_recorded_at) basis_at,
     coalesce(v2.pricing_basis,p.pricing_basis) basis_kind,v2.quote_method basis_method,v2.sor_version_id basis_sor_version_id,v2.sor_code basis_sor_code,
     v2.coverage basis_coverage,v2.unit basis_unit,v2.instructed_quantity basis_instructed_quantity,v2.claimed_quantity basis_claimed_quantity,v2.priced_quantity basis_priced_quantity,
     v2.adjustment_numerator::text basis_adjustment_numerator,v2.adjustment_denominator::text basis_adjustment_denominator,v2.net_pence basis_net_pence
    FROM app.extra_approval_revision_binding b
    LEFT JOIN app.extra_sor_revision s ON(s.tenant_id,s.id)=(b.tenant_id,b.sor_revision_id)
    LEFT JOIN app.variation_revision r ON(r.tenant_id,r.job_id,r.id)=(b.tenant_id,b.job_id,b.variation_revision_id)
    LEFT JOIN app.extra_pricing_basis p ON p.tenant_id=b.tenant_id AND p.variation_id=b.variation_id AND p.revision=s.revision
     AND p.revision_content_hash=s.content_hash AND p.pricing_basis='server_sor' AND p.basis_version IS NULL
    LEFT JOIN app.extra_pricing_basis v2 ON(v2.tenant_id,v2.job_id,v2.variation_id,v2.binding_id)=(b.tenant_id,b.job_id,b.variation_id,b.id)
     AND v2.basis_version='extra-pricing-basis.v2'
    WHERE b.tenant_id=$1 AND b.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR b.variation_id=$3)`, "t.variation_id,t.logical_revision"],
  ["requests", `SELECT r.variation_id,r.id,r.request_revision,r.binding_id,r.net_pence,r.requirement,r.server_recorded_at,r.contract_version_id,r.rule_version_id,
     o.kind outcome_kind,o.reason_code,o.actor_kind outcome_actor_kind,o.by_rule,o.server_recorded_at outcome_at
    FROM app.extra_approval_request r LEFT JOIN app.extra_approval_outcome o ON(o.tenant_id,o.request_id)=(r.tenant_id,r.id)
    WHERE r.tenant_id=$1 AND r.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR r.variation_id=$3)`, "t.variation_id,t.request_revision"],
  ["steps", `SELECT variation_id,request_id,step_index,step_role,actor_kind,approved_net_pence,server_recorded_at FROM app.extra_approval_step_fact
    WHERE tenant_id=$1 AND job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR variation_id=$3)`, "t.request_id,t.step_index"],
  ["escalations", `SELECT variation_id,request_id,step_index,eligible_roles,fired_at FROM app.extra_escalation_fact
    WHERE tenant_id=$1 AND job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR variation_id=$3)`, "t.request_id,t.step_index,t.fired_at"],
  ["links", `SELECT k.variation_id,k.id,k.request_id,k.server_recorded_at,c.kind closed_kind,c.server_recorded_at closed_at FROM app.extra_client_link k
    LEFT JOIN app.extra_client_link_closure c ON(c.tenant_id,c.link_id)=(k.tenant_id,k.id) WHERE k.tenant_id=$1 AND k.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR k.variation_id=$3)`,
    "t.server_recorded_at,t.id"],
  ["order_line_links", `SELECT id,variation_id FROM app.extra_order_line_link
    WHERE tenant_id=$1 AND job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR variation_id=$3)`, "t.id"],
  ["duplicate_links", `SELECT id,kind,duplicate_id,canonical_id,server_recorded_at FROM app.extra_duplicate_link
    WHERE tenant_id=$1 AND job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR duplicate_id=$3 OR canonical_id=$3)`, "t.server_recorded_at,t.id"],
  ["order_revisions", `SELECT id,work_order_id,revision,status,created_at FROM app.work_order_revision
    WHERE tenant_id=$1 AND id IN(SELECT origin_revision_id FROM extras UNION SELECT current_revision_id FROM extras)`, "t.id"],
  ["order_lines", `SELECT revision_id,position,scope_item_id,client_line_reference,sor_code,unit,quantity,rate_pence FROM app.work_order_line
    WHERE tenant_id=$1 AND revision_id IN(SELECT origin_revision_id FROM extras UNION SELECT current_revision_id FROM extras)`, "t.revision_id,t.position"],
  ["contract_versions", `SELECT cv.id,cv.contract_id,cv.revision,cv.rule_version_id,rv.revision rule_revision,cv.document->'inclusionRule' inclusion_rule FROM app.client_contract_version cv
    JOIN app.approval_rule_version rv ON(rv.tenant_id,rv.id)=(cv.tenant_id,cv.rule_version_id) WHERE cv.tenant_id=$1 AND cv.id IN(SELECT contract_version_id FROM extras)`, "t.id"],
  ["rate_items", `SELECT i.version_id,i.code,i.description,i.unit,i.rate_pence,s.reference,s.effective_from::text effective_from FROM app.sor_item i
    JOIN app.sor_version s ON(s.tenant_id,s.id)=(i.tenant_id,i.version_id)
    WHERE i.tenant_id=$1 AND (i.version_id,i.code) IN(SELECT sor_version_id,sor_code FROM extras WHERE sor_code IS NOT NULL
     UNION SELECT basis_sor_version_id,basis_sor_code FROM bindings WHERE basis_sor_code IS NOT NULL)`, "t.version_id,t.code"],
  ["rate_includes", `SELECT x.version_id,x.code,x.includes_text FROM app.sor_item_includes x
    WHERE x.tenant_id=$1 AND (x.version_id,x.code) IN(SELECT sor_version_id,sor_code FROM extras WHERE sor_code IS NOT NULL
     UNION SELECT basis_sor_version_id,basis_sor_code FROM bindings WHERE basis_sor_code IS NOT NULL)`, "t.version_id,t.code"],
  // CC-S2c: the current (latest) binding judged by the guard's own routines (0787, EXECUTE for the runtime since 0789), in the same snapshot.
  ["entitlement", `SELECT x.extra_id variation_id,cb.id binding_id,app.xa_entitlement_flags($1,x.job_id,x.extra_id,cb.id) flags,
     CASE WHEN cb.id IS NULL THEN NULL ELSE app.xa_entitlement_valid_outcome($1,x.job_id,x.extra_id,cb.id) END valid_outcome,
     CASE WHEN cb.id IS NULL THEN false ELSE app.xa_entitlement_needs_reprice($1,x.job_id,x.extra_id,cb.id) END needs_reprice,
     CASE WHEN cb.id IS NULL THEN NULL ELSE app.xa_entitlement_inherited_outcome($1,x.job_id,x.extra_id,cb.id) END inherited_outcome
    FROM extras x LEFT JOIN LATERAL (SELECT b.id FROM app.extra_approval_revision_binding b WHERE (b.tenant_id,b.job_id,b.variation_id)=($1,x.job_id,x.extra_id)
     ORDER BY b.logical_revision DESC LIMIT 1) cb ON true`, "t.variation_id"],
  ["decisions", `SELECT d.variation_id,d.decision_number,d.binding_id,d.work_order_revision_id,d.outcome,d.reason_code,d.rationale,to_jsonb(d.flags) flags,
     d.actor_membership_id,d.decided_at FROM app.extra_entitlement_decision d
    WHERE d.tenant_id=$1 AND d.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR d.variation_id=$3)`, "t.variation_id,t.decision_number"],
  ["request_evidence", `SELECT l.request_id,l.item_count,
     coalesce((SELECT jsonb_agg(jsonb_build_object('ordinal',e.ordinal,'role',e.evidence_role,'evidenceId',e.evidence_id,'sha256',e.sha256,
              'invalidated',(SELECT jsonb_build_object('reasonCode',i.reason_code,'invalidatedAt',to_char(i.invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) FROM app.evidence_invalidation i WHERE (i.tenant_id,i.evidence_id)=(e.tenant_id,e.evidence_id))) ORDER BY e.ordinal)
      FROM app.extra_request_evidence e WHERE (e.tenant_id,e.request_id)=(l.tenant_id,l.request_id)),'[]'::jsonb) items
    FROM app.extra_request_evidence_list l WHERE l.tenant_id=$1 AND l.request_id IN(SELECT id FROM requests)`, "t.request_id"],
  ["export_lines", `SELECT l.id,l.extra_id,l.batch_id,l.approval_request_id,l.approved_net_pence,b.server_recorded_at exported_at FROM app.billing_export_line l
    JOIN app.billing_export_batch b ON(b.tenant_id,b.id)=(l.tenant_id,l.batch_id) WHERE l.tenant_id=$1 AND l.job_id=ANY($2::uuid[]) AND ($3::uuid IS NULL OR l.extra_id=$3)`, "t.id"],
  ["matches", `SELECT m.export_line_id,f.source,f.invoice_number,m.external_invoice_line_id,f.job_id,f.id fact_id,f.source_event_id FROM app.billing_line_match m
    JOIN app.billing_fact f ON(f.tenant_id,f.id)=(m.tenant_id,m.fact_id)
    WHERE m.tenant_id=$1 AND m.export_line_id IN(SELECT id FROM export_lines) AND f.payload->>'factType'='invoiced'`, "t.export_line_id,t.external_invoice_line_id"],
  ["runs", `SELECT r.id,r.job_id,r.source,r.invoice_number,r.projection,r.server_recorded_at FROM app.billing_allocation_run r
    WHERE r.tenant_id=$1 AND r.job_id IN(SELECT job_id FROM matches)
    AND NOT EXISTS(SELECT 1 FROM app.billing_allocation_run n WHERE n.tenant_id=r.tenant_id AND n.predecessor_id=r.id)`, "t.id"],
  // Every run of each matched invoice, with what it held: a credit or rejection leaves no allocation, so its acceptance is read here.
  ["invoice_runs", `SELECT r.id,r.job_id,r.source,r.invoice_number,to_char(r.server_recorded_at AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') run_us,coalesce(r.projection->'held','[]'::jsonb) held
    FROM app.billing_allocation_run r WHERE r.tenant_id=$1 AND (r.job_id,r.source,r.invoice_number) IN(SELECT job_id,source,invoice_number FROM matches)`, "t.id"],
  ["allocations", `SELECT a.id,a.run_id,a.export_line_id,a.source_ref,a.rule,a.matched_extra_numerator::text n,a.matched_extra_denominator::text d,
     NOT EXISTS(SELECT 1 FROM app.billing_allocation_run x WHERE x.tenant_id=a.tenant_id AND x.predecessor_id=a.run_id) current,
     r.server_recorded_at run_at,to_char(r.server_recorded_at AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') run_us,coalesce(r.projection->'held','[]'::jsonb) run_held,r.job_id run_job_id,r.source run_source,r.invoice_number run_invoice_number,a.external_invoice_line_id
    FROM app.contractor_receipt_line_allocation a JOIN app.billing_allocation_run r ON(r.tenant_id,r.id)=(a.tenant_id,a.run_id)
    WHERE a.tenant_id=$1 AND (r.job_id,r.source,r.invoice_number,a.external_invoice_line_id) IN(SELECT job_id,source,invoice_number,external_invoice_line_id FROM matches)`, "t.run_id,t.id"],
  ["billing_facts", `SELECT f.id,f.job_id,f.source,f.invoice_number,f.payload->>'factType' fact_type,f.source_event_id,f.match_valid,f.server_recorded_at,
     to_char(f.server_recorded_at AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') recorded_us,
     f.payload->>'reconciliationId' reconciliation_id,f.payload->>'originalEventId' original_event_id,
     (SELECT coalesce(jsonb_agg(x->>'externalInvoiceLineId'),'[]'::jsonb) FROM jsonb_array_elements(coalesce(f.payload->'lineAdjustments','[]'::jsonb)) x) adjusted_lines
    FROM app.billing_fact f
    WHERE f.tenant_id=$1 AND (f.job_id,f.source,f.invoice_number) IN(SELECT job_id,source,invoice_number FROM matches)`, "t.server_recorded_at,t.id"],
];
export const FACTS_STATEMENT = `WITH ${FACT_SETS.map(([name, sql]) => `${name} AS MATERIALIZED (${sql})`).join(",\n")}
SELECT jsonb_build_object(${FACT_SETS.map(([name, , order]) => `'${name}',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY ${order}),'[]'::jsonb) FROM ${name} t)`).join(",")}) facts`;
/** Top-level timestamp columns (every `*_at`, and the order revision's `created_at`) come back as Date, as node-postgres returns them. */
const revive = (rows: Row[]): Row[] => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k.endsWith("_at") && typeof v === "string" ? new Date(v) : v])));

type Hold = { sourceEventId: string; reason: string };
/**
 * Whether a run held this observation. A held entry names the observation's source event id, except a reversal held for want of its
 * original payment: the deriver names that movement by its reconciliation id. Matching every entry on the source event id alone let a
 * held reversal whose reconciliation id equals an accepted payment's observation id hide that payment.
 */
function heldBy(held: Hold[], f: Row) {
  return held.some(h => h.reason === "ORIGINAL_MOVEMENT_REQUIRED"
    ? f.fact_type === "payment_reversed" && h.sourceEventId === f.reconciliation_id
    : h.sourceEventId === f.source_event_id);
}

/**
 * One invoice can carry lines from several jobs (and the original order), and an import can hold competing observations of one
 * invoice. Only facts about this extra's own matched line belong in its history: the exact invoice fact the line was matched on,
 * a credit or rejection of that invoice fact that adjusts that line and that a run accepted, and a payment or reversal allocated to
 * that line. Times compare at the database's microsecond precision (recorded_us, run_us): a JavaScript Date keeps only milliseconds.
 */
function concernsLine(f: Row, lineMatches: Row[], lineAllocations: Row[], invoiceRuns: Row[]) {
  if (f.fact_type === "invoiced") return lineMatches.some(m => m.fact_id === f.id);
  // A credit or rejection is applied only once a run of its invoice, recorded after it, did not hold it (a policy hold, for example
  // one at the same instant as a payment, leaves it out of every amount).
  if (f.fact_type === "credited" || f.fact_type === "rejected")
    return lineMatches.some(m => m.source_event_id === f.original_event_id && (f.adjusted_lines as string[]).includes(m.external_invoice_line_id as string))
      && invoiceRuns.some(r => r.job_id === f.job_id && r.source === f.source && r.invoice_number === f.invoice_number
        && (f.recorded_us as string) <= (r.run_us as string) && !heldBy(r.held as Hold[], f));
  // The allocator records a movement under its reconciliation id (a movement without one is held and never allocated). The
  // observation must also have been accepted by that allocation run: recorded before it and not among the facts it held (a
  // later observation reusing the id with different money is a conflict the importer holds).
  return f.reconciliation_id !== null && lineAllocations.some(a => a.source_ref === f.reconciliation_id
    && (f.recorded_us as string) <= (a.run_us as string) && !heldBy(a.run_held as Hold[], f));
}

/**
 * The invoice fact a run's projected amounts were derived from. A fresh derivation needs exactly one valid invoice observation;
 * once a competing one arrives every later run only carries the earlier amounts forward. So the amounts belong to the earliest
 * valid invoice observation, and a line matched through any other observation has no projected amounts. Ordered at microsecond
 * precision, so two observations within one millisecond are not left to the id tie-break.
 */
function derivationInvoice(facts: Row[], m: Row) {
  return facts.filter(f => f.fact_type === "invoiced" && f.match_valid === true && f.job_id === m.job_id && f.source === m.source && f.invoice_number === m.invoice_number)
    .sort((a, b) => ((a.recorded_us as string) < (b.recorded_us as string) ? -1 : (a.recorded_us as string) > (b.recorded_us as string) ? 1 : 0) || String(a.id).localeCompare(String(b.id)))[0]?.id ?? null;
}

/**
 * The claimed figures for the extra as it is priced now: the current binding's v2 rate-code basis (a free-text extra priced
 * against a selected code, or a revision that changed the quantity), else the SOR revision the current binding prices, else
 * the extra's original SOR capture. The same rule as the rate item, so `claimed` and `rateItem` describe one price.
 */
function claimedOf(current: Row | undefined, sor: Row[]) {
  if (current?.basis_sor_code) return { coverage: current.basis_coverage, rateCode: current.basis_sor_code, unit: current.basis_unit,
    instructedQuantity: current.basis_instructed_quantity ?? null, claimedQuantity: current.basis_claimed_quantity, pricedQuantity: current.basis_priced_quantity,
    adjustment: { numerator: String(current.basis_adjustment_numerator), denominator: String(current.basis_adjustment_denominator) }, netPence: Number(current.basis_net_pence) };
  // A current price that is neither a rate-code basis nor an SOR revision (a surveyor quote) has no claimed figures: the original
  // capture is no longer the price.
  if (current && current.source_kind !== "server_sor") return null;
  const s = (current?.sor_revision_id ? sor.find(x => x.id === current.sor_revision_id) : undefined) ?? sor[0];
  return s ? { coverage: s.coverage, rateCode: s.sor_code, unit: s.unit, instructedQuantity: s.instructed_quantity ?? null, claimedQuantity: s.claimed_quantity, pricedQuantity: s.quantity,
    adjustment: { numerator: String(s.adjustment_numerator), denominator: String(s.adjustment_denominator) }, netPence: Number(s.net_pence) } : null;
}

async function loadFacts(db: TenantTransaction, tenant: string, jobs: string[], extra: string | null) {
  const raw = (await db.$client.query<{ facts: Record<string, Row[]> }>(FACTS_STATEMENT, [tenant, jobs, extra])).rows[0]!.facts;
  const set = (name: string) => revive(raw[name] ?? []);
  const extras = set("extras"), events = set("events"), sor = set("sor"), bindings = set("bindings"), requests = set("requests"), steps = set("steps"),
    escalations = set("escalations"), links = set("links"), duplicateLinks = set("duplicate_links"), orderLineLinks = set("order_line_links"), orderRevisions = set("order_revisions"), orderLines = set("order_lines"),
    contractVersions = set("contract_versions"), rateItems = set("rate_items"), rateIncludes = set("rate_includes"), exportLines = set("export_lines"), matches = set("matches"), runs = set("runs"),
    allocations = set("allocations"), invoiceRuns = set("invoice_runs"), billingFacts = set("billing_facts"), entitlement = set("entitlement"), decisions = set("decisions"), requestEvidence = set("request_evidence");
  const by = <T extends Row>(rows: T[], key: string) => { const m = new Map<string, T[]>(); for (const r of rows) { const k = r[key] as string; const bucket = m.get(k); if (bucket) bucket.push(r); else m.set(k, [r]); } return m; };
  const ev = by(events, "variation_id"), bi = by(bindings, "variation_id"), rq = by(requests, "variation_id"), st = by(steps, "request_id"), es = by(escalations, "request_id"),
    lk = by(links, "variation_id"), ex = by(exportLines, "extra_id"), sr = by(sor, "variation_id"), en = by(entitlement, "variation_id"), de = by(decisions, "variation_id"),
    re = new Map(requestEvidence.map(r => [r.request_id as string, r]));
  const revisions = new Map(orderRevisions.map(r => [r.id as string, { ...r, lines: orderLines.filter(l => l.revision_id === r.id) } as Row & { lines: Row[] }]));
  return {
    extras: extras.map(e => {
      const id = e.extra_id as string, exportLine = ex.get(id)?.[0] ?? null;
      // The rate item the extra is priced against: the current binding's v2 rate-code basis (a free-text extra priced
      // against a selected code), otherwise the code and version captured on the extra.
      const current = bi.get(id)?.at(-1);
      const rate = current?.basis_sor_code ? { version: current.basis_sor_version_id as string, code: current.basis_sor_code as string }
        : e.sor_code ? { version: e.sor_version_id as string, code: e.sor_code as string } : null;
      const lineMatches = exportLine ? matches.filter(m => m.export_line_id === exportLine.id) : [];
      // Allocations are found by the invoice line they were derived for, not by the export line the writer attached: when
      // observations compete for a line id that attachment is not reliable. Only a line matched through the invoice observation
      // the amounts were derived from owns them (as for the projected amounts below).
      const ownMatches = lineMatches.filter(m => derivationInvoice(billingFacts, m) === m.fact_id);
      const lineAllocations = allocations.filter(a => ownMatches.some(m => a.run_job_id === m.job_id && a.run_source === m.source
        && a.run_invoice_number === m.invoice_number && a.external_invoice_line_id === m.external_invoice_line_id));
      return { row: e, id, jobId: e.job_id as string, rateCode: rate?.code ?? null, events: ev.get(id) ?? [], bindings: bi.get(id) ?? [], sor: sr.get(id)?.[0] ?? null, claimed: claimedOf(current, sr.get(id) ?? []),
        requests: (rq.get(id) ?? []).map(r => ({ ...r, steps: st.get(r.id as string) ?? [], escalations: es.get(r.id as string) ?? [], evidence: re.get(r.id as string) ?? null }) as Row & { steps: Row[]; escalations: Row[]; evidence: Row | null }), links: lk.get(id) ?? [],
        entitlement: en.get(id)?.[0] ?? null, decisions: de.get(id) ?? [],
        duplicateLinks: duplicateLinks.filter(l => l.duplicate_id === id || l.canonical_id === id),
        onClientOrder: orderLineLinks.some(l => l.variation_id === id),
        originRevision: revisions.get(e.origin_revision_id as string) ?? null, currentRevision: revisions.get(e.current_revision_id as string) ?? null,
        contract: contractVersions.find(c => c.id === e.contract_version_id) ?? null,
        rateItem: rate ? rateItems.find(i => i.version_id === rate.version && i.code === rate.code) ?? null : null,
        rateIncludes: rate ? (rateIncludes.find(i => i.version_id === rate.version && i.code === rate.code)?.includes_text as string | undefined) ?? null : null,
        exportLine, invoiceLines: lineMatches.map(m => ({ match: m, run: derivationInvoice(billingFacts, m) !== m.fact_id ? null
          : runs.find(r => r.source === m.source && r.invoice_number === m.invoice_number && r.job_id === m.job_id) ?? null })),
        allocations: lineAllocations, billingFacts: billingFacts.filter(f => lineMatches.some(m => m.job_id === f.job_id && m.source === f.source && m.invoice_number === f.invoice_number)
          && concernsLine(f, lineMatches, lineAllocations, invoiceRuns)) };
    }),
  };
}

type LoadedExtra = Awaited<ReturnType<typeof loadFacts>>["extras"][number];
type ListFilter = { orderReference?: string | undefined; rateCode?: string | undefined; clientContractId?: string | undefined; teamId?: string | undefined; raisedFrom?: string | undefined; raisedTo?: string | undefined };

/** The work list and claim search filters, one rule for both. The rate code is the one the extra is priced against (the
 * current binding's v2 basis, else the captured code), so a free-text extra priced later against a code is found by it. */
function listFilterMatches(f: ListFilter, e: LoadedExtra, team: string | null) {
  const raised = e.row.raised_at as Date;
  return (f.orderReference === undefined || e.row.order_reference === f.orderReference)
    && (f.rateCode === undefined || e.rateCode === f.rateCode)
    && (f.clientContractId === undefined || e.row.contract_id === lc(f.clientContractId))
    && (f.teamId === undefined || team === lc(f.teamId))
    && (f.raisedFrom === undefined || raised >= new Date(f.raisedFrom))
    && (f.raisedTo === undefined || raised <= new Date(f.raisedTo));
}

/** The fields the work list and claim search items share. */
function listItemBase(e: LoadedExtra, team: string | null) {
  return { jobId: e.jobId, extraId: e.id, description: e.row.description, orderReference: e.row.order_reference, rateCode: e.rateCode,
    clientContractId: e.row.contract_id, teamId: team, raisedAt: iso(e.row.raised_at) };
}


const orderRevision = (e: Extra, which: "originRevision" | "currentRevision") => {
  const r = e[which];
  if (!r) throw new ExtraCommercialReadError("NOT_FOUND");
  return { workOrderId: r.work_order_id as string, reference: e.row.order_reference as string, revisionId: r.id as string, revision: Number(r.revision), status: r.status as "ordered" | "cancelled",
    lines: r.lines.map(l => ({ position: Number(l.position), scopeItemId: l.scope_item_id as string, clientLineReference: (l.client_line_reference as string | null) ?? null, rateCode: l.sor_code as string,
      unit: l.unit as string, quantity: l.quantity as string, ratePence: Number(l.rate_pence) })) };
};
/** The binding's recorded basis: an ENT-3c or v2 rate-code basis, or a v2 surveyor quote (its method only: the note stays internal). */
const basis = (b: Row) => !b.basis_at ? { kind: "basis_not_recorded" as const }
  : b.basis_kind === "surveyor_quoted" ? { kind: "surveyor_quoted" as const, method: b.basis_method as "quotation", recordedAt: iso(b.basis_at) }
  : { kind: "server_sor" as const, recordedAt: iso(b.basis_at) };
const lifecycle = (e: Extra): ExtraWorkInput["lifecycle"] => {
  // The effective state, as app.xa_latest_kind derives it: a duplicate event reversed by an unlink no longer counts.
  const kind = e.events.filter(x => x.superseded !== true).at(-1)?.kind as string | undefined;
  if (kind === undefined) throw new ExtraCommercialReadError("INCONSISTENT_WORK_INPUT");
  if (["exported", "billed", "part_paid", "paid", "credited", "billing_rejected"].includes(kind)) return "exported";
  return kind as ExtraWorkInput["lifecycle"];
};
type Step = { index: number; kind: string; role: string };
const nextStep = (r: Extra["requests"][number]): NonNullable<ExtraWorkInput["request"]>["nextStep"] => {
  const required = ((r.requirement as { steps?: Step[] })?.steps ?? []).slice().sort((x, y) => x.index - y.index);
  const done = new Set(r.steps.map(s => Number(s.step_index)));
  const step = required.find(s => !done.has(s.index));
  if (!step) return null;
  if (step.kind === "contract_rule") return { kind: "contract_rule" };
  if (step.role === "client_approver") return { kind: "client" };
  const escalated = r.escalations.filter(x => Number(x.step_index) === step.index).flatMap(x => x.eligible_roles as string[]);
  return { kind: "company", eligibleRoles: [...new Set([step.role, ...escalated])].sort() };
};
const zero = exactPence(0n);
const sum = (values: ExactPence[]) => values.reduce(addExactPence, zero);
const invoiceLine = (x: Extra["invoiceLines"][number]) => {
  const line = (x.run?.projection as { lines: { lineId: string; billedNet: unknown; creditedNet: unknown; paidNet: unknown; rejected: boolean }[] } | undefined)?.lines
    .find(l => l.lineId === x.match.external_invoice_line_id);
  return line ? { billed: parseExactPence(line.billedNet), credited: parseExactPence(line.creditedNet), paid: parseExactPence(line.paidNet), rejected: line.rejected } : null;
};
function billingTotals(e: Extra) {
  if (!e.exportLine) return null;
  const lines = e.invoiceLines.map(invoiceLine).filter(l => l !== null);
  return { billedNet: serializeExactPence(sum(lines.map(l => l.billed))), creditedNet: serializeExactPence(sum(lines.map(l => l.credited))),
    paidNet: serializeExactPence(sum(lines.map(l => l.paid))), rejected: lines.some(l => l.rejected) };
}
const inclusionRule = (e: Extra) => {
  const r = e.contract?.inclusion_rule as { ratesIncludeAncillaries?: "yes" | "no" | "unknown"; clause?: string } | null | undefined;
  return r ? { recorded: true, ratesIncludeAncillaries: r.ratesIncludeAncillaries ?? "unknown", clause: r.clause ?? null } : { recorded: false, ratesIncludeAncillaries: "unknown" as const, clause: null };
};
const decisionOf = (d: Row) => ({ decisionNumber: Number(d.decision_number), bindingId: d.binding_id as string, workOrderRevisionId: d.work_order_revision_id as string,
  outcome: d.outcome as "additional", reasonCode: d.reason_code as "not_on_order", rationale: d.rationale as string, flags: d.flags as "no_rate_code"[],
  actorMembershipId: d.actor_membership_id as string, decidedAt: iso(d.decided_at) });
/**
 * The current binding's entitlement state, as app.xa_entitlement_blocked judges it from the same four routines: the valid decision is the latest one
 * on the binding made against the order's current revision; decisions that exist but none valid (an order revision since) need a fresh one; an
 * included or unclear hold on an earlier binding carries over to an undecided reprice.
 */
function entitlementState(e: Extra) {
  const x = e.entitlement;
  if (!x) throw new ExtraCommercialReadError("INCONSISTENT_WORK_INPUT");
  const binding = (x.binding_id as string | null) ?? null, flags = (x.flags as string[]) as "no_rate_code"[];
  const own = binding === null ? [] : e.decisions.filter(d => d.binding_id === binding);
  const valid = own.filter(d => d.work_order_revision_id === e.row.current_revision_id).at(-1) ?? null;
  if ((valid?.outcome ?? null) !== ((x.valid_outcome as string | null) ?? null)) throw new ExtraCommercialReadError("INCONSISTENT_WORK_INPUT");
  const staleDecision = valid === null && own.length > 0, inherited = (x.inherited_outcome as "additional" | null) ?? null, needsReprice = Boolean(x.needs_reprice);
  const reconsider = valid !== null ? valid.outcome !== "additional" : staleDecision || (inherited !== null && inherited !== "additional");
  const blocked = binding !== null && (needsReprice || (valid !== null ? valid.outcome !== "additional" : own.length > 0 || (inherited ?? "additional") !== "additional" || flags.length > 0));
  return { bindingId: binding, flags, latestDecisionNumber: e.decisions.reduce((m, d) => Math.max(m, Number(d.decision_number)), 0),
    validDecision: valid ? decisionOf(valid) : null, staleDecision, inheritedOutcome: inherited, needsReprice, blocked, reconsider };
}
/** The state without the classifier-only `reconsider` (it is `blocked` without the reprice part). */
const publicState = ({ reconsider: _reconsider, ...rest }: ReturnType<typeof entitlementState>) => rest;
const requestEvidenceOf = (r: Extra["requests"][number]) => r.evidence
  ? { status: "recorded" as const, requestId: r.id as string, requestRevision: Number(r.request_revision), items: r.evidence.items as { ordinal: number; role: "origin_photo"; evidenceId: string; sha256: string; invalidated: { reasonCode: "object_revoked"; invalidatedAt: string } | null }[] }
  : { status: "not_recorded" as const, requestId: r.id as string, requestRevision: Number(r.request_revision) };

function workInput(e: Extra, scope: Scope): ExtraWorkInput {
  const latest = e.requests.at(-1) ?? null, life = lifecycle(e);
  const group = scope.jobs.find(j => j.jobId === e.jobId)?.duplicateGroups.find(g => g.extras.some(x => x.extraId === e.id)) ?? null;
  return {
    version: "extra-work-input.v1", lifecycle: life,
    // No evidence-attach command exists on main and no route enforces the rule's evidence flags, so "add evidence" is not an
    // action any role can perform today: the evidence gate is not entered from stored data (pure tests cover the state).
    evidence: null,
    priced: life === "logged" ? e.bindings.length > 0 || e.sor !== null : latest?.net_pence !== null && latest?.net_pence !== undefined,
    request: life === "logged" ? null : latest ? { nextStep: latest.outcome_kind ? null : nextStep(latest) } : null,
    entitlement: (() => {
      const x = entitlementState(e);
      // A decision is recorded against a binding (xa_decide_entitlement), so an unbound capture is not offered one: submitting binds it.
      return x.bindingId === null ? { flags: [], validDecision: null } : { flags: x.flags, validDecision: x.validDecision?.outcome ?? null, reconsider: x.reconsider, needsReprice: x.needsReprice };
    })(),
    duplicate: { unresolved: group !== null, excludedMembershipIds: [] },
    billing: life === "exported" ? billingTotals(e) : null,
  };
}

/** DB-B1: the approved net amount of an approved or exported extra. An exported extra uses the amount frozen in its billing file; an approved one
 * its latest request's, which is the request the billing file would take (app.cb_candidates). Any other lifecycle has none, so an older approval
 * never shows beside a newer price that is still waiting. */
function approvedNetPence(e: Extra): number | null {
  const life = lifecycle(e), latest = e.requests.at(-1);
  if (life === "exported") return num(e.exportLine?.approved_net_pence);
  return life === "approved" && latest?.outcome_kind === "approved" ? num(latest.net_pence) : null;
}

/** Members who reported or priced any member of the duplicate group; they may not resolve it (§3). */
function duplicateExcluded(facts: Facts, scope: Scope, e: Extra): string[] {
  const group = scope.jobs.find(j => j.jobId === e.jobId)?.duplicateGroups.find(g => g.extras.some(x => x.extraId === e.id));
  if (!group) return [];
  const members = facts.extras.filter(x => group.extras.some(g => g.extraId === x.id));
  return [...new Set(members.flatMap(x => [x.row.raising_membership_id as string | null, ...x.bindings.map(b => b.actor_membership_id as string)]).filter((m): m is string => !!m))].sort();
}
/** The list classification of one extra, or null when its stored facts form an impossible snapshot. Only that refusal is isolated. */
function classifyOrNull(facts: Facts, scope: Scope, e: Extra) {
  try {
    const input = workInput(e, scope);
    input.duplicate.excludedMembershipIds = duplicateExcluded(facts, scope, e);
    return classifyExtraWork(input);
  } catch (error) {
    if (error instanceof ExtraCommercialReadError && error.code === "INCONSISTENT_WORK_INPUT") return null;
    throw error;
  }
}
function revisionsOf(e: Extra) {
  const latest = e.requests.at(-1)?.id;
  return e.requests.map(r => ({
    requestId: r.id as string, requestRevision: Number(r.request_revision), netPence: num(r.net_pence), priced: r.net_pence !== null,
    status: (r.outcome_kind ?? (r.id === latest ? "pending" : "superseded")) as "pending",
    openedAt: iso(r.server_recorded_at), basis: r.binding_id ? basis(e.bindings.find(b => b.id === r.binding_id) ?? {}) : null,
    revisionReason: notRecorded("CC-S1"), answersRequest: notRecorded("CC-S1"),
    outcome: r.outcome_kind ? { kind: r.outcome_kind as "approved", reasonCode: (r.reason_code as string | null) ?? null, actorKind: r.outcome_actor_kind as "member", byRule: Boolean(r.by_rule), recordedAt: iso(r.outcome_at) } : null,
    steps: r.steps.map(s => ({ stepIndex: Number(s.step_index), role: s.step_role as string, actorKind: s.actor_kind as "member", approvedNetPence: num(s.approved_net_pence), recordedAt: iso(s.server_recorded_at) })),
  }));
}

export class ExtraCommercialReadRepository {
  constructor(private readonly pool: Pool) {}

  private async read<T>(context: VerifiedTenantContext, session: string, read: ExtraCommercialRead, job: string | null, extra: string | null,
    work: (db: TenantTransaction, scope: Scope, facts: Facts, tenant: string) => Promise<T>, contractFilter?: string): Promise<T> {
    if (!uuid.safeParse(session).success || (job !== null && !uuid.safeParse(job).success) || (extra !== null && !uuid.safeParse(extra).success)
      || (contractFilter !== undefined && !uuid.safeParse(contractFilter).success)) throw new ExtraCommercialReadError("INVALID_QUERY");
    if (process.env.JOBGUARD_ENV !== "synthetic_demo") throw new ExtraCommercialReadError("MODE_FORBIDDEN");
    const tenant = lc(context.tenantId);
    try {
      return await withTenant(this.pool, context, async db => {
        const readScope = async () => scopeV1.parse((await db.$client.query<{ s: unknown }>("SELECT app.cr_read_scope($1) s", [session])).rows[0]!.s) as Scope;
        // The duplicate groups come from app.cr_read_scope, a separate statement (and snapshot) from the facts. A capture, price
        // revision or disposition committing in between could pair groups and facts that never coexisted, so the scope is read again
        // after the facts and the read is retried until both scope reads agree (dispositions are append-only, so no change reverts).
        // A per-job read only consumes that job's grant and groups, so changes on the caller's other jobs never force a retry.
        const consistencyKey = (s: Scope) => JSON.stringify(job === null ? s : { ...s, jobs: s.jobs.filter(j => j.jobId === lc(job)) });
        let scope = await readScope(), facts: Facts | null = null, jobs: string[] = [];
        for (let attempt = 0; attempt < 3 && facts === null; attempt++) {
          if (!extraCommercialReadAllowed(scope.role, read)) throw new ExtraCommercialReadError("PERMISSION_DENIED");
          // A job outside the caller's grants, another company's job, or an unknown job reads the same: not found.
          jobs = job === null ? scope.jobs.map(j => j.jobId) : scope.jobs.some(j => j.jobId === lc(job)) ? [lc(job)] : [];
          if (job !== null && jobs.length === 0) throw new ExtraCommercialReadError("NOT_FOUND");
          const loaded = await loadFacts(db, tenant, jobs, extra === null ? null : lc(extra)), again = await readScope();
          if (consistencyKey(again) === consistencyKey(scope)) facts = loaded;
          scope = again;
        }
        if (facts === null) throw new ExtraCommercialReadError("DATABASE_UNAVAILABLE");
        if (extra !== null && facts.extras.length !== 1) throw new ExtraCommercialReadError("NOT_FOUND");
        if (contractFilter !== undefined && facts.extras.some(e => e.row.contract_id !== lc(contractFilter))) throw new ExtraCommercialReadError("NOT_FOUND");
        return work(db, scope, facts, tenant);
      });
    } catch (error) { failure(error); }
  }

  /** F1: what was ordered against what is claimed, the rate item, versions, duplicates; S2 fields are explicit not_recorded. */
  async entitlementContext(context: VerifiedTenantContext, session: string, jobId: string, extraId: string, options: { clientContractId?: string } = {}) {
    return this.read(context, session, "entitlement_context", jobId, extraId, async (_db, scope, facts) => {
      const e = facts.extras[0]!, binding = e.bindings.at(-1) ?? null, item = e.rateItem, contract = e.contract;
      if (!contract) throw new ExtraCommercialReadError("NOT_FOUND");
      const state = entitlementState(e), latestRequest = e.requests.at(-1) ?? null;
      const groups = scope.jobs.find(j => j.jobId === e.jobId)!.duplicateGroups.filter(g => g.extras.some(x => x.extraId === e.id));
      return extraEntitlementContextV1.parse({
        version: "extra-entitlement-context.v1", environment: "synthetic_demo", jobId: e.jobId, extraId: e.id,
        extra: { description: e.row.description, rateCode: e.row.sor_code ?? null, raisedAt: iso(e.row.raised_at) },
        originOrder: orderRevision(e, "originRevision"), currentOrder: orderRevision(e, "currentRevision"), orderRevisionCurrent: e.row.origin_revision_id === e.row.current_revision_id,
        claimed: e.claimed ?? notRecorded("CC-S1"),
        rateItem: item ? { rateListVersionId: item.version_id, rateListReference: item.reference, effectiveFrom: item.effective_from, code: item.code, description: item.description, unit: item.unit, ratePence: Number(item.rate_pence) } : null,
        contract: { clientContractId: contract.contract_id, versionId: contract.id, revision: Number(contract.revision), ruleVersionId: contract.rule_version_id, ruleRevision: Number(contract.rule_revision) },
        currentBinding: binding ? { bindingId: binding.id, logicalRevision: Number(binding.logical_revision), sourceKind: binding.source_kind, netPence: num(binding.net_pence), basis: basis(binding) } : null,
        inclusionRule: inclusionRule(e), rateIncludes: item ? (e.rateIncludes === null ? { recorded: false } : { recorded: true, text: e.rateIncludes }) : null,
        flags: state.flags, decision: publicState(state), requestEvidence: latestRequest ? requestEvidenceOf(latestRequest) : null,
        originEvidence: { photoEvidenceId: e.row.evidence_id ?? null, residentConfirmationEvidenceId: e.row.resident_confirmation_evidence_id ?? null },
        duplicateCandidates: groups.map(g => ({ groupId: g.groupId, extras: g.extras.map(x => ({ extraId: x.extraId, description: x.description })) })),
      });
    }, options.clientContractId);
  }

  /** F2: every request with its amount and outcome; pending kept apart from approved; reasons for revisions arrive with CC-S1. */
  async askedAgainstApproved(context: VerifiedTenantContext, session: string, jobId: string, extraId: string, options: { clientContractId?: string } = {}) {
    return this.read(context, session, "asked_against_approved", jobId, extraId, async (_db, _scope, facts) => {
      const e = facts.extras[0]!;
      const summary = askedAgainstApprovedSummary(e.requests.map(r => ({ requestId: r.id, requestRevision: Number(r.request_revision), netPence: num(r.net_pence),
        outcome: r.outcome_kind ? { kind: r.outcome_kind, reasonCode: r.reason_code ?? null } : null })));
      return askedAgainstApprovedV1.parse({ version: "extra-asked-against-approved.v1", environment: "synthetic_demo", jobId: e.jobId, extraId: e.id, revisions: revisionsOf(e),
        firstRequestedNetPence: summary.firstRequestedNetPence, pendingNetPence: summary.pendingNetPence, latestUnpricedPending: summary.latestUnpricedPending,
        approvedNetPence: summary.approvedNetPence, differencePence: summary.differencePence });
    }, options.clientContractId);
  }

  /** F4: open extras on the caller's covered jobs, one state each, with age. Contractor members only. */
  async workList(context: VerifiedTenantContext, session: string, rawQuery: unknown) {
    const parsed = extraWorkListQueryV1.safeParse(rawQuery);
    if (!parsed.success) throw new ExtraCommercialReadError("INVALID_QUERY");
    const f = parsed.data;
    return this.read(context, session, "work_list", null, null, async (db, scope, facts) => {
      const now = (await db.$client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      const items = [], unreadable: z.infer<typeof extraUnreadableItemV1>[] = [];
      for (const e of facts.extras) {
        const team = scope.jobs.find(j => j.jobId === e.jobId)?.teamId ?? null;
        const raised = e.row.raised_at as Date;
        if (!listFilterMatches(f, e, team)) continue;
        const c = classifyOrNull(facts, scope, e);
        if (c === null) { unreadable.push({ jobId: e.jobId, extraId: e.id, error: "INCONSISTENT_WORK_INPUT" as const }); continue; }
        if (!c.open || (f.states !== undefined && !f.states.includes(c.state))) continue;
        const since = maxDate([raised, ...e.events.map(x => x.server_recorded_at as Date), ...e.bindings.map(b => b.server_recorded_at as Date),
          ...e.requests.flatMap(r => [r.server_recorded_at as Date, r.outcome_at as Date | null, ...r.steps.map(s => s.server_recorded_at as Date), ...r.escalations.map(x => x.fired_at as Date)]),
          e.exportLine?.exported_at as Date | undefined, ...e.billingFacts.map(x => x.server_recorded_at as Date), ...e.decisions.map(d => d.decided_at as Date),
          // #1273 LATER: this extra's own duplicate link or unlink (not one naming it canonical), and a client link's issue or closure, also change the effective state.
          ...e.duplicateLinks.filter(l => l.duplicate_id === e.id).map(l => l.server_recorded_at as Date), ...e.links.flatMap(k => [k.server_recorded_at as Date, k.closed_at as Date | null])]);
        items.push({ ...listItemBase(e, team), state: c.state, precedence: c.precedence, ownerRoles: [...c.ownerRoles], nextAction: c.nextAction,
          excludedMembershipIds: [...c.excludedMembershipIds], balance: c.balance, approvedNetPence: approvedNetPence(e), onClientOrder: e.onClientOrder,
          stateSince: since.toISOString(), ageSeconds: Math.max(0, Math.floor((now.getTime() - since.getTime()) / 1000)) });
      }
      // Same whole-second age: the earlier stateSince (millisecond ISO, so string order is time order) lists first; id only on an exact tie.
      items.sort((x, y) => x.precedence - y.precedence || y.ageSeconds - x.ageSeconds || (x.stateSince < y.stateSince ? -1 : x.stateSince > y.stateSince ? 1 : 0) || (x.extraId < y.extraId ? -1 : 1));
      return extraWorkListV1.parse({ version: "extra-work-list.v1", environment: "synthetic_demo", generatedAt: now.toISOString(), items, unreadable });
    });
  }

  /** F5 search: every extra on the caller's covered jobs, open or closed, newest first, so any extra's claim record can be found.
   * Same callers and scope as the claim record; the work list's filters plus status and a limit. Never searches resident contact. */
  async claimSearch(context: VerifiedTenantContext, session: string, rawQuery: unknown) {
    const parsed = extraClaimSearchQueryV1.safeParse(rawQuery);
    if (!parsed.success) throw new ExtraCommercialReadError("INVALID_QUERY");
    const f = parsed.data, status = f.status ?? "all", limit = f.limit ?? 50;
    return this.read(context, session, "claim_record", null, null, async (db, scope, facts) => {
      const now = (await db.$client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      const items = [], unreadable: z.infer<typeof extraUnreadableItemV1>[] = [];
      for (const e of facts.extras) {
        const team = scope.jobs.find(j => j.jobId === e.jobId)?.teamId ?? null;
        if (!listFilterMatches(f, e, team)) continue;
        const c = classifyOrNull(facts, scope, e);
        if (c === null) { unreadable.push({ jobId: e.jobId, extraId: e.id, error: "INCONSISTENT_WORK_INPUT" as const }); continue; }
        if ((status === "open" && !c.open) || (status === "closed" && c.open)) continue;
        const base = listItemBase(e, team);
        items.push(c.open ? { ...base, open: true as const, state: c.state, nextAction: c.nextAction } : { ...base, open: false as const, closedReason: c.closedReason });
      }
      items.sort((x, y) => (x.raisedAt < y.raisedAt ? 1 : x.raisedAt > y.raisedAt ? -1 : x.extraId < y.extraId ? -1 : 1));
      return extraClaimSearchV1.parse({ version: "extra-claim-search.v1", environment: "synthetic_demo", generatedAt: now.toISOString(),
        // The limit bounds each array, so a mass of unreadable extras can't make an unbounded response; either overflowing truncates.
        truncated: items.length > limit || unreadable.length > limit, items: items.slice(0, limit), unreadable: unreadable.slice(0, limit) });
    });
  }

  /** F5: the contractor-only per-extra history, assembled from existing rows in time order. Fees only for the retained fee reader. */
  async claimRecord(context: VerifiedTenantContext, session: string, jobId: string, extraId: string, options: { clientContractId?: string } = {}) {
    return this.read(context, session, "claim_record", jobId, extraId, (db, scope, facts) => this.claimRecordOf(db, session, scope, facts), options.clientContractId);
  }

  /** CC-X1 (docs/contracts/extra-claim-export-v1.md section 2): exactly the caller's claim record, with the export time, the exporter and a
   * SHA-256 of the record's canonical JSON. Same callers and refusals as the claim record. One audit event per export, in the same
   * transaction; refusals are not stored and no command receipt is made. */
  async claimExport(context: VerifiedTenantContext, session: string, jobId: string, extraId: string, options: { clientContractId?: string } = {}) {
    return this.read(context, session, "claim_record", jobId, extraId, async (db, scope, facts) => {
      const record = await this.claimRecordOf(db, session, scope, facts);
      const now = (await db.$client.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      const digest = sha256Hex(claimExportCanonicalJson(record));
      await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${scope.membershipId}`, eventType: "contractor.extra.claim_exported",
        subjectType: "extra", subjectRef: record.extraId, payload: { references: { job: record.jobId, extra: record.extraId, environment: "synthetic_demo" },
          hashes: { record: digest }, classifications: { action: "commercial" } } }]);
      return extraClaimExportV1.parse({ version: "extra-claim-export.v1", environment: "synthetic_demo", exportedAt: now.toISOString(), exportedByMembershipId: scope.membershipId,
        sha256: digest, record });
    }, options.clientContractId);
  }

  private async claimRecordOf(db: TenantTransaction, session: string, scope: Scope, facts: Facts) {
    {
      const e = facts.extras[0]!;
      const fees = scope.feeReader ? ((await db.$client.query<{ r: { contributions: Row[] } }>("SELECT app.cr_fee_trail($1,$2,$3) r", [session, e.jobId, e.id])).rows[0]!.r.contributions) : null;
      const history: { at: string; kind: string; ref: string; detail: Record<string, unknown> }[] = [];
      const push = (at: Date, kind: string, ref: string, detail: Record<string, unknown> = {}) => history.push({ at: at.toISOString(), kind, ref, detail });
      for (const r of [e.originRevision, e.currentRevision]) if (r && !history.some(h => h.ref === r.id)) push(r.created_at as Date, "order_revision", r.id as string, { revision: Number(r.revision), status: r.status });
      push(e.row.raised_at as Date, "raised", e.id, { kind: e.row.origin_kind });
      for (const x of e.events) push(x.server_recorded_at as Date, "event", `${e.id}:${x.sequence}`, { kind: x.kind, reasonCode: x.reason_code ?? null, reversedByUnlink: x.superseded === true });
      for (const b of e.bindings) push(b.server_recorded_at as Date, "priced", b.id as string, { logicalRevision: Number(b.logical_revision), sourceKind: b.source_kind, netPence: num(b.net_pence), basis: basis(b).kind });
      for (const r of e.requests) {
        push(r.server_recorded_at as Date, "request_opened", r.id as string, { requestRevision: Number(r.request_revision), netPence: num(r.net_pence) });
        for (const s of r.steps) push(s.server_recorded_at as Date, "step_approved", `${r.id}:${s.step_index}`, { stepIndex: Number(s.step_index), role: s.step_role, actorKind: s.actor_kind });
        for (const x of r.escalations) push(x.fired_at as Date, "escalated", `${r.id}:${x.step_index}`, { stepIndex: Number(x.step_index), eligibleRoles: x.eligible_roles as string[] });
        if (r.outcome_kind) push(r.outcome_at as Date, "outcome", r.id as string, { kind: r.outcome_kind, reasonCode: r.reason_code ?? null, actorKind: r.outcome_actor_kind });
      }
      for (const k of e.links) {
        push(k.server_recorded_at as Date, "client_link_issued", k.id as string, { requestId: k.request_id });
        if (k.closed_kind) push(k.closed_at as Date, "client_link_closed", k.id as string, { kind: k.closed_kind });
      }
      for (const d of e.decisions) push(d.decided_at as Date, "entitlement_decided", `${e.id}:decision:${d.decision_number}`, { decisionNumber: Number(d.decision_number), outcome: d.outcome as string,
        reasonCode: d.reason_code as string, bindingId: d.binding_id as string });
      for (const l of e.duplicateLinks) push(l.server_recorded_at as Date, "duplicate_link", l.id as string, { kind: l.kind, duplicateId: l.duplicate_id, canonicalId: l.canonical_id });
      if (e.exportLine) push(e.exportLine.exported_at as Date, "exported", e.exportLine.id as string, { batchId: e.exportLine.batch_id, approvedNetPence: num(e.exportLine.approved_net_pence) });
      for (const f of e.billingFacts) push(f.server_recorded_at as Date, "billing_fact", f.id as string, { factType: f.fact_type, source: f.source, invoiceNumber: f.invoice_number, matchValid: Boolean(f.match_valid) });
      for (const c of fees ?? []) push(new Date(c.recordedAt as string), "fee_contribution", `${c.derivationId}:${c.allocationId}`, { period: c.period, rule: c.rule });
      history.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
      const groups = scope.jobs.find(j => j.jobId === e.jobId)!.duplicateGroups.filter(g => g.extras.some(x => x.extraId === e.id));
      return extraClaimRecordV1.parse({
        version: "extra-claim-record.v1", environment: "synthetic_demo", jobId: e.jobId, extraId: e.id,
        order: { originRevision: orderRevision(e, "originRevision"), currentRevision: orderRevision(e, "currentRevision") },
        origin: { kind: e.row.origin_kind, description: e.row.description, rateCode: e.row.sor_code ?? null, raisedAt: iso(e.row.raised_at), raisedByMembershipId: e.row.raising_membership_id ?? null,
          siteVisitId: e.row.site_visit_id ?? null, photoEvidenceId: e.row.evidence_id ?? null, residentConfirmationEvidenceId: e.row.resident_confirmation_evidence_id ?? null },
        pricing: e.bindings.map(b => ({ bindingId: b.id, logicalRevision: Number(b.logical_revision), sourceKind: b.source_kind, netPence: num(b.net_pence), basis: basis(b), recordedAt: iso(b.server_recorded_at) })),
        entitlement: { inclusionRule: inclusionRule(e), current: publicState(entitlementState(e)), decisions: e.decisions.map(decisionOf) },
        requests: revisionsOf(e), requestEvidence: e.requests.map(requestEvidenceOf),
        duplicates: { links: e.duplicateLinks.map(l => ({ linkId: l.id, kind: l.kind, duplicateId: l.duplicate_id, canonicalId: l.canonical_id, recordedAt: iso(l.server_recorded_at) })),
          unresolvedCandidates: groups.map(g => ({ groupId: g.groupId, extras: g.extras.map(x => ({ extraId: x.extraId, description: x.description })) })) },
        billing: {
          exportLine: e.exportLine ? { exportLineId: e.exportLine.id, batchId: e.exportLine.batch_id, requestId: e.exportLine.approval_request_id, approvedNetPence: Number(e.exportLine.approved_net_pence), exportedAt: iso(e.exportLine.exported_at) } : null,
          invoiceLines: e.invoiceLines.flatMap(x => {
            const l = invoiceLine(x);
            if (!l || !x.run) return [];
            const outstanding = addExactPence(addExactPence(l.billed, exactPence(-l.credited.numerator, l.credited.denominator)), exactPence(-l.paid.numerator, l.paid.denominator));
            return [{ source: x.match.source, invoiceNumber: x.match.invoice_number, externalInvoiceLineId: x.match.external_invoice_line_id, runId: x.run.id,
              billedNet: serializeExactPence(l.billed), creditedNet: serializeExactPence(l.credited), paidNet: serializeExactPence(l.paid),
              balance: serializeExactPence(compareExactPence(outstanding, zero) < 0 ? zero : outstanding), rejected: l.rejected }];
          }),
          allocations: e.allocations.map(a => ({ allocationId: a.id, runId: a.run_id, sourceRef: a.source_ref, rule: a.rule, matchedExtraNet: { numerator: a.n, denominator: a.d }, current: Boolean(a.current) })),
          realConnection: notRecorded("D5"),
        },
        fees: fees ? { contributions: fees.map(c => ({ derivationId: c.derivationId, period: c.period, allocationId: c.allocationId, exportLineId: c.exportLineId, rule: c.rule,
          qualifyingPrincipal: c.qualifyingPrincipal, statements: c.statements })) } : notDisclosed,
        history,
      });
    }
  }
}
