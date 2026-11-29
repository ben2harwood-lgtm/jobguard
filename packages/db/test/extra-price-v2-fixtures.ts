// Pricing contract v2 test inputs (docs/contracts/extra-price-rules-v2.md). Made-up values only. v1 bodies are refused BASIS_REQUIRED, so the shared
// fixtures that only need "a priced extra" give a surveyor_quoted basis; tests about rate codes build server_sor bases themselves.
import { randomUUID } from "node:crypto";

type Admin = { admin: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } };
type Amount = { commandId: string; jobId: string; extraId: string; netPence: number };
export const quotedBasis = (netPence: number) => ({ kind: "surveyor_quoted", netPence, method: "quotation", note: "Fictional surveyor quotation" }) as const;
/** A price-extra.v2 body for the given net, with a quoted basis. */
export const priceV2 = (i: Amount) => ({ version: "price-extra.v2" as const, commandId: i.commandId, jobId: i.jobId, extraId: i.extraId, basis: quotedBasis(i.netPence) });
/** A revise-extra.v2 body answering the extra's latest request: response_to_rejection when it was rejected, otherwise pricing_error. With no request a random id is answered (the command is then refused on its state). */
export async function reviseV2(c: Admin, i: Amount) {
  const latest = (await c.admin.query(`SELECT q.id,o.kind FROM app.extra_approval_request q LEFT JOIN app.extra_approval_outcome o ON(o.tenant_id,o.request_id)=(q.tenant_id,q.id)
    WHERE q.job_id=$1 AND q.variation_id=$2 ORDER BY q.request_revision DESC LIMIT 1`, [i.jobId, i.extraId])).rows[0] as { id: string; kind: string | null } | undefined;
  return { version: "revise-extra.v2" as const, commandId: i.commandId, jobId: i.jobId, extraId: i.extraId, basis: quotedBasis(i.netPence),
    reason: latest?.kind === "rejected" ? "response_to_rejection" as const : "pricing_error" as const, answersRequestId: latest?.id ?? randomUUID() };
}

type Actor = { tenantId: string; membershipId: string };
type Repo = { priceExtra: (ctx: any, actor: any, raw: unknown) => Promise<Record<string, unknown>>; reviseExtra: (ctx: any, actor: any, raw: unknown) => Promise<Record<string, unknown>>;
  decideEntitlement?: (ctx: any, actor: any, raw: unknown) => Promise<Record<string, unknown>> };
type Runner = { run: (...args: unknown[]) => Promise<Record<string, unknown>> };
type Db = { $client: { query: (s: string, a: unknown[]) => Promise<{ rows: Array<{ r: Record<string, unknown> }> }> } };
/** True once 0784 is installed. Upgrade fixtures that seed a predecessor schema price the way that schema did. */
export async function pricingV2Installed(c: Admin) {
  return (await c.admin.query("SELECT to_regproc('app.xa_price_v2') IS NOT NULL installed")).rows[0].installed as boolean;
}
/** Predecessor-schema seeding only: the merged v1 PriceExtra/ReviseExtra transaction (same receipt lifecycle, xa_price and audit event). */
export async function legacyPriceV1(repo: Repo, ctx: unknown, actor: Actor, revise: boolean, i: Amount) {
  const type = revise ? "ReviseExtra" : "PriceExtra", m = actor.membershipId.toLowerCase();
  return (repo as unknown as Runner).run(ctx, actor, type, i.commandId, `${revise ? "extra-revise" : "extra-price"}:${i.jobId}:${i.extraId}:${i.commandId}`, { jobId: i.jobId, extraId: i.extraId, netPence: i.netPence },
    async (db: Db) => {
      const r = (await db.$client.query(`SELECT app.xa_price($1,$2,$3,$4,$5,${revise}) r`, [i.jobId, i.extraId, i.commandId, m, i.netPence])).rows[0]!.r;
      const refs = revise ? { request: String(r.requestId) } : { binding: String(r.bindingId) };
      return { result: r, audits: [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${m}`, eventType: revise ? "contractor.extra.revised" : "contractor.extra.priced", subjectType: "extra", subjectRef: i.extraId,
        payload: { references: { command: i.commandId, job: i.jobId, extra: i.extraId, ...refs, environment: "synthetic_demo" }, hashes: { revision: String(r.revisionHash) }, classifications: { action: "commercial" } } }] };
    });
}
/** True once 0787 (entitlement decisions) is installed. */
export async function entitlementInstalled(c: Admin) {
  return (await c.admin.query("SELECT to_regproc('app.xa_decide_entitlement') IS NOT NULL installed")).rows[0].installed as boolean;
}
/** The job's current work-order revision: the one a surveyor's screen shows. */
export async function orderRevisionOf(c: Admin, jobId: string) {
  return (await c.admin.query("SELECT cur.revision_id FROM app.work_order w JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id) WHERE w.job_id=$1", [jobId])).rows[0]!.revision_id as string;
}
/** The number of the extra's latest entitlement decision (0 for none): the one a surveyor's screen shows. */
export async function latestDecisionOf(c: Admin, extraId: string) {
  return (await c.admin.query("SELECT coalesce(max(decision_number),0)::int n FROM app.extra_entitlement_decision WHERE variation_id=$1", [extraId])).rows[0]!.n as number;
}
/** A decide-extra-entitlement.v1 body: the given binding is genuinely additional (or another outcome), against the order revision and latest decision shown. */
export const decideV1 = (i: { jobId: string; extraId: string; bindingId: string; workOrderRevisionId: string; expectedDecisionNumber: number }, outcome: "additional" | "included_in_order" | "included_in_rate" | "unclear" = "additional",
  reasonCode = "not_on_order", rationale = "Fictional: the work is not on the order", commandId = randomUUID()) =>
  ({ version: "decide-extra-entitlement.v1" as const, commandId, jobId: i.jobId, extraId: i.extraId, bindingId: i.bindingId, workOrderRevisionId: i.workOrderRevisionId, expectedDecisionNumber: i.expectedDecisionNumber, outcome, reasonCode, rationale });
/** Shared fixtures that only need "an approvable priced extra": the pricing surveyor also records that the binding is additional (docs/contracts/extra-entitlement-v1.md).
 * On a predecessor schema nothing is recorded. Returns the decision result, or null. */
export async function fixtureDecideAdditional(c: Admin, repo: Repo, ctx: unknown, actor: Actor, i: { jobId: string; extraId: string; bindingId: string }) {
  if (!repo.decideEntitlement || !await entitlementInstalled(c)) return null;
  // A replayed price or revision returns the same binding: its decision already stands.
  const done = (await c.admin.query("SELECT 1 FROM app.extra_entitlement_decision WHERE variation_id=$1 AND binding_id=$2 AND outcome='additional'", [i.extraId, i.bindingId])).rows.length > 0;
  return done ? null : repo.decideEntitlement(ctx, actor, decideV1({ ...i, workOrderRevisionId: await orderRevisionOf(c, i.jobId), expectedDecisionNumber: await latestDecisionOf(c, i.extraId) }));
}
/** Price a fixture extra with a quoted basis (or, on a predecessor schema, the way it priced), then decide it additional where 0787 is installed. */
export async function fixturePrice(c: Admin, repo: Repo, ctx: unknown, actor: Actor, i: Amount) {
  if (!await pricingV2Installed(c)) return legacyPriceV1(repo, ctx, actor, false, i);
  const r = await repo.priceExtra(ctx, actor, priceV2(i));
  const d = await fixtureDecideAdditional(c, repo, ctx, actor, { jobId: i.jobId, extraId: i.extraId, bindingId: String(r.bindingId) });
  // Late pricing of a submitted, unpriced extra opens a request: an additional decision may complete its held rule step.
  return d?.ruleStepRecorded === true ? { ...r, state: d.state } : r;
}
export async function fixtureRevise(c: Admin, repo: Repo, ctx: unknown, actor: Actor, i: Amount) {
  if (!await pricingV2Installed(c)) return legacyPriceV1(repo, ctx, actor, true, i);
  const r = await repo.reviseExtra(ctx, actor, await reviseV2(c, i));
  const d = await fixtureDecideAdditional(c, repo, ctx, actor, { jobId: i.jobId, extraId: i.extraId, bindingId: String(r.bindingId) });
  return d?.ruleStepRecorded === true ? { ...r, state: d.state } : r;
}
/** Record "additional" against the extra's current binding, for fixtures whose pricing is itself under test (raw priceExtra/reviseExtra, or a
 * capture-time rate-code binding created at submission). A no-op on a predecessor schema or when that binding is already decided additional. */
export async function fixtureDecideLatest(c: Admin, repo: Repo, ctx: unknown, actor: Actor, i: { jobId: string; extraId: string }) {
  if (!await entitlementInstalled(c)) return null;
  const binding = (await c.admin.query("SELECT id FROM app.extra_approval_revision_binding WHERE variation_id=$1 ORDER BY logical_revision DESC LIMIT 1", [i.extraId])).rows[0]?.id as string | undefined;
  return binding ? fixtureDecideAdditional(c, repo, ctx, actor, { ...i, bindingId: binding }) : null;
}
