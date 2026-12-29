import { priceV2, reviseV2, fixturePrice, fixtureRevise, fixtureDecideLatest } from "./extra-price-v2-fixtures.js";
import { testActorContext, testBoundTenantContext } from "./tenant-context-test-utils.js";
import { readFileSync } from "node:fs";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { resolveExtraDuplicateCandidates } from "../src/extra-duplicate-candidates.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ContractorRepository, requireContractorRequestContext, ExtraApprovalRepository, ExtraRepository, readExtraDuplicateCandidates, withTenant } from "../src/index.js";
import { cluster, world, code, type World } from "./contractor-billing-fixtures.js";
import { direct, invite } from "./site-extra-fixtures.js";
import { approveInput } from "./extra-approval-chain-fixtures.js";
import { ownerTx, receipt } from "./extra-fixtures.js";
let c: Awaited<ReturnType<typeof cluster>>;
beforeAll(async () => { c = await cluster(); }, 240000);
afterAll(async () => { await c?.close(); });
const read = async (w: World, job = w.s.jobId, actor = w.w.members.supervisor.member) => readExtraDuplicateCandidates(c.runtime, await testActorContext(c.admin, w.ctx, actor), actor, job);
async function agreement(w: World) {
 const result = await read(w);
 const truth = await ownerTx(c, w.w.p.tenantId, async db => (await db.$client.query("SELECT app.cb_unresolved($1,$2) value", [w.w.p.tenantId, w.s.jobId])).rows[0]!.value);
 expect(result.groups.length > 0).toBe(truth);
 // 0818 asks for groups only on jobs with an extra: every job in the work-list scope must still name exactly the export gate's groups.
 const scope = await withTenant(c.runtime, w.ctx, async db => (await db.$client.query("SELECT app.cr_read_scope($1) s", [w.session])).rows[0]!.s as { jobs: { jobId: string; duplicateGroups: unknown[] }[] });
 const direct = await ownerTx(c, w.w.p.tenantId, async db => (await db.$client.query(`SELECT j.id,(SELECT coalesce(jsonb_agg(jsonb_build_object('groupId',u.group_id,'extras',u.extras) ORDER BY u.group_id),'[]'::jsonb)
  FROM app.extra_duplicate_unresolved($1,j.id) u) g FROM app.job j WHERE j.tenant_id=$1 AND j.id=ANY($2::uuid[])`, [w.w.p.tenantId, scope.jobs.map(j => j.jobId)])).rows as { id: string; g: unknown[] }[]);
 expect(new Map(scope.jobs.map(j => [j.jobId, j.duplicateGroups]))).toEqual(new Map(direct.map(r => [r.id, r.g])));
 expect(scope.jobs.find(j => j.jobId === w.s.jobId)!.duplicateGroups).toHaveLength(result.groups.length);
 return result;
}
async function pair(w: World, sameCode = true) {
 const second = await invite(c, w.w, "operative", { kind: "team", id: w.w.demo.teamId });
 // Direct merged raise preserves two distinct site actors; price through the existing surveyor command.
 const result: string[] = [];
 for (const actor of [w.w.members.operative, second]) {
  const raised = await new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, actor.member), direct(w.w, actor, { jobId: w.s.jobId, ...(sameCode ? { sorItem: { versionId: w.w.demo.sorVersionId, code: "CLEAR-GUTTER" } } : {}) }));
  await fixturePrice(c, new ExtraApprovalRepository(c.runtime), await testActorContext(c.admin, w.ctx, w.w.members.surveyor.member), w.w.members.surveyor.member, { commandId: randomUUID(), jobId: w.s.jobId, extraId: raised.variationId, netPence: 338 });
  const submitted = await new ExtraApprovalRepository(c.runtime).submitExtra(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, { version: "submit-extra.v1", commandId: randomUUID(), jobId: w.s.jobId, extraId: raised.variationId });
  await new ExtraApprovalRepository(c.runtime).approveExtraStep(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, approveInput({ jobId: w.s.jobId, requestId: String(submitted.requestId), hash: String(submitted.revisionHash), net: 338 }, 0));
  result.push(raised.variationId);
 }
 return result as [string, string];
}
// EP-CC-S1 (0784): a v2 rate-code price records its code on the basis row only. Each plan raises one extra (captured with a code or free text) and prices,
// submits and approves it with the given v2 basis.
type Plan = { captured?: string; basis: Record<string, unknown> };
async function pricedPair(w: World, plans: [Plan, Plan]) {
 const second = await invite(c, w.w, "operative", { kind: "team", id: w.w.demo.teamId });
 const approvals = new ExtraApprovalRepository(c.runtime), surveyor = w.w.members.surveyor.member, supervisor = w.w.members.supervisor.member;
 const result: string[] = [];
 for (const [i, actor] of [w.w.members.operative, second].entries()) {
  const plan = plans[i]!;
  const raised = await new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, actor.member), direct(w.w, actor, { jobId: w.s.jobId, ...(plan.captured ? { sorItem: { versionId: w.w.demo.sorVersionId, code: plan.captured } } : {}) }));
  const priced = await approvals.priceExtra(await testActorContext(c.admin, w.ctx, surveyor), surveyor, { version: "price-extra.v2", commandId: randomUUID(), jobId: w.s.jobId, extraId: raised.variationId, basis: plan.basis });
  const submitted = await approvals.submitExtra(await testActorContext(c.admin, w.ctx, supervisor), supervisor, { version: "submit-extra.v1", commandId: randomUUID(), jobId: w.s.jobId, extraId: raised.variationId });
  await fixtureDecideLatest(c, approvals, await testActorContext(c.admin, w.ctx, surveyor), surveyor, { jobId: w.s.jobId, extraId: raised.variationId });
  await approvals.approveExtraStep(await testActorContext(c.admin, w.ctx, supervisor), supervisor, approveInput({ jobId: w.s.jobId, requestId: String(submitted.requestId), hash: String(submitted.revisionHash), net: Number(priced.netPence) }, 0));
  result.push(raised.variationId);
 }
 return result as [string, string];
}
const rateCode = (sorCode: string, claimedQuantity = "2") => ({ kind: "server_sor", sorCode, claimedQuantity });
const quotedAt = (netPence: number) => ({ kind: "surveyor_quoted", netPence, method: "quotation", note: "Fictional quotation" });
it("two free-text captures priced to the same rate code are one duplicate group and block export; the captured code stays NULL", async () => {
 const w = await world(c), [a, b] = await pricedPair(w, [{ basis: rateCode("CLEAR-GUTTER") }, { basis: rateCode("CLEAR-GUTTER") }]);
 expect((await c.admin.query("SELECT sor_code FROM app.variation WHERE id=ANY($1::uuid[])", [[a, b]])).rows).toEqual([{ sor_code: null }, { sor_code: null }]);
 expect((await c.admin.query("SELECT sor_code FROM app.extra_pricing_basis WHERE variation_id=ANY($1::uuid[])", [[a, b]])).rows).toEqual([{ sor_code: "CLEAR-GUTTER" }, { sor_code: "CLEAR-GUTTER" }]);
 const first = await agreement(w); expect(first.groups).toHaveLength(1); expect(first.groups[0]!.extras.map(x => x.extraId).sort()).toEqual([a, b].sort());
 expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 // Linking resolves it exactly as for captured codes.
 await new ExtraApprovalRepository(c.runtime).markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: a, canonicalId: b });
 expect((await agreement(w)).groups).toEqual([]);
 const lines = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 await w.exported();
 const after = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 expect(lines.some(x => x.extraId === a)).toBe(false);
 expect(after.filter(x => x.extraId === b)).toHaveLength(1); expect(after.some(x => x.extraId === a)).toBe(false);
}, 120000);
it("a captured code and a free-text capture priced to that code match in either order; different codes and quoted prices do not", async () => {
 for (const plans of [[{ captured: "CLEAR-GUTTER", basis: quotedAt(338) }, { basis: rateCode("CLEAR-GUTTER") }], [{ basis: rateCode("CLEAR-GUTTER") }, { captured: "CLEAR-GUTTER", basis: quotedAt(338) }]] as Array<[Plan, Plan]>) {
  const w = await world(c), [a, b] = await pricedPair(w, plans);
  const found = await agreement(w); expect(found.groups).toHaveLength(1); expect(found.groups[0]!.extras.map(x => x.extraId).sort()).toEqual([a, b].sort());
  expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 }
 const different = await world(c); await pricedPair(different, [{ basis: rateCode("CLEAR-GUTTER") }, { basis: rateCode("REPAIR-DOOR") }]);
 expect((await agreement(different)).groups).toEqual([]);
 const quoted = await world(c); await pricedPair(quoted, [{ basis: quotedAt(338) }, { basis: quotedAt(338) }]);
 expect((await agreement(quoted)).groups).toEqual([]);
}, 240000);
it("two operatives remain separate and priced; linking and unlinking agree with the export blocker, including replays", async () => {
 const w = await world(c), [a, b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime);
 const first = await agreement(w); expect(first.groups).toHaveLength(1); expect(first.groups[0]!.extras.map(x => x.extraId).sort()).toEqual([a, b].sort());
 expect(JSON.stringify(first)).not.toMatch(/pence|price|amount/i);
 const prices = (await c.admin.query("SELECT variation_id,signed_delta_pence::integer net FROM app.variation_revision WHERE variation_id=ANY($1::uuid[])", [[a, b]])).rows;
 expect(prices.map(x => x.net)).toEqual([338, 338]);
 expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 const mark = { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: a, canonicalId: b };
 const linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, mark);
 expect(await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, mark)).toEqual(linked);
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, { ...mark, canonicalId: w.s.extraId }))).toBe("COMMAND_CONFLICT");
 expect((await agreement(w)).groups).toEqual([]);
 // LP-6d: the billing read is bound to the finance session's own context, as the billing route binds it.
 const financeCtx = requireContractorRequestContext(await new ContractorRepository(c.runtime).resolveSession(w.session));
 const candidates = await withTenant(c.runtime, financeCtx, async db => (await db.$client.query("SELECT app.cb_candidates($1,$2,$3) lines", [w.session, w.s.jobId, w.contract])).rows[0]!.lines as Array<{ extraId: string }>);
 expect(candidates.filter(x => x.extraId === b)).toHaveLength(1);
 expect(candidates.some(x => x.extraId === a)).toBe(false);
 const group = await new ExtraRepository(c.runtime).readDuplicateGroup(w.ctx, w.s.jobId, b);
 expect(group.effectiveOrigin.origin.variationId).toBe(a); // earliest origin survives choosing the later canonical
 const state = await read(w);
 const unlink = { version: "extra-duplicate-unlink.v1", commandId: randomUUID(), jobId: w.s.jobId, actorMembershipId: w.w.members.supervisor.member.membershipId, linkId: linked.linkId, expectedRevision: state.revision, reasonCode: "linked_in_error" };
 const extras = new ExtraRepository(c.runtime), unlinked = await extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), unlink);
 expect(await extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), unlink)).toEqual(unlinked);
 expect(await code(extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), { ...unlink, reasonCode: "wrong_pair" }))).toBe("COMMAND_CONFLICT");
 expect((await agreement(w)).groups).toHaveLength(1);
 expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
}, 120000);
it("cross-tenant jobs, uncovered grants and wrong roles fail closed", async () => {
 const w = await world(c), other = await world(c);
 expect(await code(read(w, other.s.jobId))).toBe("NOT_FOUND");
 expect(await code(read(w, w.s.jobId, w.w.otherSupervisor.member))).toBe("NOT_FOUND");
 for (const role of ["operative", "owner", "admin", "finance"] as const) expect(await code(read(w, w.s.jobId, w.w.members[role].member))).toBe("PERMISSION_DENIED");
 expect(await code(read(w, randomUUID()))).toBe("NOT_FOUND");
 const mark = { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: w.s.extraId, canonicalId: other.s.extraId };
 const approvals = new ExtraApprovalRepository(c.runtime);
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.operative.member), w.w.members.operative.member, mark))).toBe("PERMISSION_DENIED");
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, { ...mark, commandId: randomUUID() }))).toBe("NOT_FOUND");
 await agreement(w);
}, 120000);
it("stale unlinks and linking racing an export cannot export duplicate captures", async () => {
 const w = await world(c), [a, b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime);
 const marking = approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: a, canonicalId: b });
 const result = await Promise.allSettled([marking, w.exported()]); expect(result[0]!.status).toBe("fulfilled");
 const linked = await marking;
 expect(await code(new ExtraRepository(c.runtime).unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), { version: "extra-duplicate-unlink.v1", commandId: randomUUID(), jobId: w.s.jobId, actorMembershipId: w.w.members.supervisor.member.membershipId, linkId: linked.linkId, expectedRevision: 999, reasonCode: "wrong_pair" }))).toBe("STALE_REVISION");
 await agreement(w);
 const exports = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 await w.exported();
 const finalLines = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 expect(exports.some(x => x.extraId === a)).toBe(false);
 expect(finalLines.filter(x => x.extraId === b)).toHaveLength(1);
 expect(finalLines.some(x => x.extraId === a)).toBe(false);
}, 120000);

it("installed routines agree on the UTC day, visit, code, excess-line and canonical matrix", async () => {
 const w = await world(c);
 // Run the installed predicates over fictional rows without editing immutable
 // origins or server clocks. The stored-job cases above check actual RLS reads.
 const graph = (await c.admin.query("SELECT prosrc FROM pg_proc WHERE oid='app.extra_duplicate_groups(uuid,uuid)'::regprocedure")).rows[0]!.prosrc as string;
 const prior = readFileSync(new URL("../migrations/0243_contractor_billing.sql", import.meta.url), "utf8").split("CREATE FUNCTION app.cb_unresolved")[1]!.split("AS $$")[1]!.split("$$;")[0]!;
 const source = "WITH RECURSIVE members AS(SELECT * FROM jsonb_to_recordset($1::jsonb) AS m(id uuid,canonical uuid,sor_code text,priced_sor_code text,excess_of_scope_item_id uuid,site_visit_id uuid,server_recorded_at timestamptz,description text)) ";
 const boolSql = source + prior.slice(prior.indexOf("SELECT EXISTS"));
 const graphSql = source + ", " + graph.slice(graph.indexOf("edges AS"), graph.indexOf("grouped AS")) + " grouped AS(SELECT group_id FROM components GROUP BY group_id) SELECT EXISTS(SELECT 1 FROM grouped) value";
 const a = { id: "40000000-0000-4000-8000-000000000001", canonical: "40000000-0000-4000-8000-000000000001", sor_code: "GUTTER", excess_of_scope_item_id: null, site_visit_id: null, server_recorded_at: "2026-11-01T23:59:59Z", description: "Fictional gutter" };
 const b = { ...a, id: "40000000-0000-4000-8000-000000000002", canonical: "40000000-0000-4000-8000-000000000002" };
 const visit = randomUUID(), line = randomUUID();
 const cases: Array<[Record<string, unknown>, Record<string, unknown>, boolean]> = [
  [a, b, true], [a, { ...b, server_recorded_at: "2026-11-02T00:00:00Z" }, false],
  [a, { ...b, sor_code: "DOOR" }, false],
  [{ ...a, site_visit_id: visit }, { ...b, site_visit_id: randomUUID(), server_recorded_at: "2026-11-02T00:00:00Z" }, false],
  [{ ...a, site_visit_id: visit }, { ...b, site_visit_id: visit, server_recorded_at: "2026-11-02T00:00:00Z" }, true],
  [{ ...a, sor_code: null, excess_of_scope_item_id: line }, { ...b, sor_code: null, excess_of_scope_item_id: line }, true],
  [{ ...a, sor_code: null, excess_of_scope_item_id: line }, { ...b, sor_code: null, excess_of_scope_item_id: randomUUID() }, false],
  [a, { ...b, canonical: a.canonical }, false],
  // Existing OR semantics: same UTC day matches despite a different visit, and
  // same SoR code matches despite a different excess line. Do not narrow export.
  [{ ...a, site_visit_id: visit }, { ...b, site_visit_id: randomUUID() }, true],
  [{ ...a, excess_of_scope_item_id: line }, { ...b, excess_of_scope_item_id: randomUUID() }, true],
 ];
 for (const [left, right, expected] of cases) {
  const args = [JSON.stringify([left, right]), w.w.p.tenantId, w.s.jobId];
  const truth = (await c.admin.query(boolSql, [args[0]])).rows[0]!.exists;
  const result = (await c.admin.query(graphSql, [args[0]])).rows[0]!.value;
  expect(truth).toBe(expected); expect(result).toBe(truth);
 }
 // 0784: the current binding's v2 rate code (priced_sor_code) is matched against the captured and priced codes of the other extra, under the same
 // visit/day and canonical rules. The 0243 boolean has no priced code, so these are checked against the graph alone.
 const priced: Array<[Record<string, unknown>, Record<string, unknown>, boolean]> = [
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, { ...b, sor_code: null, priced_sor_code: "GUTTER" }, true],
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, b, true], [a, { ...b, sor_code: null, priced_sor_code: "GUTTER" }, true],
  [{ ...a, priced_sor_code: "DOOR" }, { ...b, sor_code: "WINDOW", priced_sor_code: "DOOR" }, true],
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, { ...b, sor_code: null, priced_sor_code: "DOOR" }, false],
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, { ...b, sor_code: null }, false],
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, { ...b, sor_code: null, priced_sor_code: "GUTTER", server_recorded_at: "2026-11-02T00:00:00Z" }, false],
  [{ ...a, sor_code: null, priced_sor_code: "GUTTER" }, { ...b, sor_code: null, priced_sor_code: "GUTTER", canonical: a.canonical }, false],
 ];
 for (const [left, right, expected] of priced)
  expect((await c.admin.query(graphSql, [JSON.stringify([left, right])])).rows[0]!.value, JSON.stringify([left, right])).toBe(expected);
 await agreement(w);
}, 120000);

// ENT-3-RELINK-FIX: authored before 0966. Real PostgreSQL execution is required in CI.
const markInput = (w: World, duplicateId: string, canonicalId: string) => ({
 version: "mark-duplicate.v1", commandId: randomUUID(), jobId: w.s.jobId, duplicateId, canonicalId,
});
async function unlinkInput(w: World, linkId: string) {
 return { version: "extra-duplicate-unlink.v1", commandId: randomUUID(), jobId: w.s.jobId,
  actorMembershipId: w.w.members.supervisor.member.membershipId, linkId,
  expectedRevision: (await read(w)).revision, reasonCode: "linked_in_error" };
}
async function relinkSnapshot(w: World) {
 const tables = ["extra_duplicate_link", "extra_event", "extra_origin", "extra_approval_request", "extra_approval_outcome", "command_receipt", "audit_event"];
 return Promise.all(tables.map(async table => (await c.admin.query(
  `SELECT row_to_json(x)::text value FROM app.${table} x WHERE tenant_id=$1 ORDER BY row_to_json(x)::text`, [w.w.p.tenantId])).rows));
}
for (const reverse of [false, true]) it(`ENT-3 relink ${reverse ? "opposite" : "same"} direction exports once and preserves replay/history`, async () => {
 const w = await world(c), [a, b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime), extras = new ExtraRepository(c.runtime);
 const actor = w.w.members.supervisor.member;
 const first = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor), actor, markInput(w, a, b));
 const un = await unlinkInput(w, String(first.linkId));
 await extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), un);
 const mark = markInput(w, reverse ? b : a, reverse ? a : b);
 const linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor), actor, mark);
 expect(linked.linkId).not.toBe(first.linkId);
 const beforeReplay = await relinkSnapshot(w);
 expect(await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor), actor, mark)).toEqual(linked);
 expect(await relinkSnapshot(w)).toEqual(beforeReplay);
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor), actor, { ...mark, canonicalId: w.s.extraId }))).toBe("COMMAND_CONFLICT");
 expect(await relinkSnapshot(w)).toEqual(beforeReplay);
 expect((await agreement(w)).groups).toEqual([]);
 // A replay of the old unlink never reverses the fresh link.
 await extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), un);
 expect((await read(w)).activeLinks).toMatchObject([{ linkId: linked.linkId, duplicateId: mark.duplicateId, canonicalId: mark.canonicalId }]);
 await w.exported();
 const lines = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 expect(lines.filter(x => x.extraId === mark.canonicalId)).toHaveLength(1);
 expect(lines.some(x => x.extraId === mark.duplicateId)).toBe(false);
 expect((await c.admin.query("SELECT kind FROM app.extra_duplicate_link WHERE job_id=$1 ORDER BY kind", [w.s.jobId])).rows).toEqual([{kind:"link"},{kind:"link"},{kind:"unlink"}]);
 expect(await code(extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), await unlinkInput(w, String(linked.linkId))))).toBe("EXTRA_EXPORTED");
}, 120000);

it("ENT-3 unlink restores separate approved extras through the existing command and export paths", async () => {
 // Distinct free-text work has no deterministic candidate; a mistaken manual link is reversible.
 const w = await world(c), [a, b] = await pair(w, false), approvals = new ExtraApprovalRepository(c.runtime);
 const linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), w.w.members.supervisor.member, markInput(w, a, b));
 await new ExtraRepository(c.runtime).unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), await unlinkInput(w, String(linked.linkId)));
 expect((await read(w)).activeLinks).toEqual([]);
 // The original approval remains immutable; revising the formerly duplicate side still requires a new approval.
 const revised = await fixtureRevise(c, approvals, await testActorContext(c.admin, w.ctx, w.w.members.surveyor.member), w.w.members.surveyor.member, { commandId: randomUUID(), jobId: w.s.jobId, extraId: a, netPence: 339, });
 await approvals.approveExtraStep(await testActorContext(c.admin, w.ctx, w.w.supervisor2.member), w.w.supervisor2.member, approveInput({jobId:w.s.jobId,
  requestId:String(revised.requestId),hash:String(revised.revisionHash),net:339},0));
 await w.exported();
 const lines = (await w.repo.read(w.ctx, w.session, w.s.jobId)).exports.flatMap(x => x.artifact.lines);
 expect(lines.filter(x => x.extraId === a)).toHaveLength(1);
 expect(lines.filter(x => x.extraId === b)).toHaveLength(1);
}, 120000);

it("ENT-3 relink refuses a forged actor, uncovered grant, wrong role and foreign tenant without effects", async () => {
 const w = await world(c), foreign = await world(c), [a,b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime);
 const linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,markInput(w,a,b));
 await new ExtraRepository(c.runtime).unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),await unlinkInput(w,String(linked.linkId)));
 const before = await relinkSnapshot(w), otherBefore = await relinkSnapshot(foreign);
 const mark = markInput(w,a,b);
 for (const actor of [w.w.members.operative.member,w.w.otherSupervisor.member,foreign.w.members.supervisor.member]) {
  expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor),actor,mark))).toBe("PERMISSION_DENIED");
 }
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,{...mark,actorMembershipId:w.w.members.owner.member.membershipId}))).toBe("INVALID_COMMAND");
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,{...mark,canonicalId:foreign.s.extraId}))).toBe("NOT_FOUND");
 // Prove the database itself binds p_actor to the receipt, even if the repository is bypassed.
 // LP-6d: the call is bound to the forged p_actor's own credential, so the receipt check (not the binding) refuses it.
 const forged = w.w.supervisor2.member.membershipId;
 const forgedContext = await testBoundTenantContext(c.admin, w.w.p.tenantId, forged);
 await expect(ownerTx(c,w.w.p.tenantId,async db => {
  const commandId = await receipt(db,w.w.p.tenantId,w.s.jobId,a,w.w.members.supervisor.member.membershipId,"MarkDuplicate");
  await db.$client.query("SELECT app.xa_mark_duplicate($1,$2,$3,$4,$5,$6)",
   [w.s.jobId,a,b,commandId,w.w.supervisor2.member.membershipId,randomUUID()]);
 },forgedContext)).rejects.toMatchObject({message:"INVALID_COMMAND"});
 expect(await relinkSnapshot(w)).toEqual(before); expect(await relinkSnapshot(foreign)).toEqual(otherBefore);
},120000);

it("ENT-3 relink racing unlink serializes to an active fresh link or unresolved candidates", async () => {
 const w = await world(c), [a,b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime), extras = new ExtraRepository(c.runtime);
 const actor = w.w.members.supervisor.member, first = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor),actor,markInput(w,a,b));
 // If unlink wins, relink may succeed; if relink sees the active link it must fail closed.
 const unlink = await unlinkInput(w,String(first.linkId));
 const result = await Promise.allSettled([extras.unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),unlink),approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor),actor,markInput(w,b,a))]);
 expect(result[0]!.status).toBe("fulfilled");
 const view = await agreement(w);
 if(result[1]!.status === "fulfilled") {
  expect(view.activeLinks).toHaveLength(1); expect(view.groups).toEqual([]);
 } else {
  expect(["INVALID_TRANSITION","INVALID_COMMAND"]).toContain(result[1]!.reason.code);
  expect(view.activeLinks).toEqual([]); expect(view.groups).toHaveLength(1);
  expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
  await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, actor),actor,markInput(w,b,a));
 }
 await w.exported();
 const lines = (await w.repo.read(w.ctx,w.session,w.s.jobId)).exports.flatMap(x=>x.artifact.lines);
 expect(lines.filter(x=>x.extraId===a)).toHaveLength(1); expect(lines.some(x=>x.extraId===b)).toBe(false);
},120000);

it("ENT-3 reversal never promotes a duplicate-dismissed pending approval to approved", async () => {
 const w = await world(c), approvals = new ExtraApprovalRepository(c.runtime);
 const raised = await new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, w.w.members.operative.member),direct(w.w,w.w.members.operative,{jobId:w.s.jobId}));
 const extraId = raised.variationId;
 await fixturePrice(c, approvals, await testActorContext(c.admin, w.ctx, w.w.members.surveyor.member), w.w.members.surveyor.member, { commandId:randomUUID(),jobId:w.s.jobId,extraId,netPence:338 });
 const pending = await approvals.submitExtra(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,{version:"submit-extra.v1",commandId:randomUUID(),jobId:w.s.jobId,extraId});
 const linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,markInput(w,extraId,w.s.extraId));
 await new ExtraRepository(c.runtime).unlinkDuplicate(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),await unlinkInput(w,String(linked.linkId)));
 expect(await code(approvals.approveExtraStep(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),w.w.members.supervisor.member,approveInput({jobId:w.s.jobId,
  requestId:String(pending.requestId),hash:String(pending.revisionHash),net:338},0)))).toBe("STALE_REVISION");
 expect((await c.admin.query("SELECT kind FROM app.extra_approval_outcome WHERE request_id=$1",[pending.requestId])).rows).toEqual([{kind:"duplicate"}]);
 await w.exported();
 const lines = (await w.repo.read(w.ctx,w.session,w.s.jobId)).exports.flatMap(x=>x.artifact.lines);
 expect(lines.some(x=>x.extraId===extraId)).toBe(false);
},120000);

// LP-6d: contractor_session binds its own credential, so a session command runs in that session's own request, as the route does.
const ctxOf = async (session: string) => requireContractorRequestContext(await new ContractorRepository(c.runtime).resolveSession(session));
const resolveAs = async (_w: World, session: string, job: string, raw: unknown) =>
 resolveExtraDuplicateCandidates(c.runtime, await ctxOf(session).catch(() => _w.ctx), session, job, raw);
async function sessionFor(w: World, actor = w.w.members.supervisor.member) {
 const session = randomUUID();
 await c.admin.query("INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '1 day')", [session, actor.tenantId, actor.membershipId, actor.identityUserId, digestOf(session)]);
 return session;
}
const disposition = (group: { id: string; fingerprint: string }, extra = {}) => ({ version: "duplicate-disposition.v1", commandId: randomUUID(), groupId: group.id, fingerprint: group.fingerprint, disposition: "not_duplicates", reasonCode: "different_work", ...extra });
async function facts(w: World) {
 return (await c.admin.query("SELECT (SELECT count(*) FROM app.command_receipt WHERE tenant_id=$1) receipts,(SELECT count(*) FROM app.extra_duplicate_disposition WHERE tenant_id=$1) facts,(SELECT count(*) FROM app.audit_event WHERE tenant_id=$1) audits", [w.w.p.tenantId])).rows[0];
}
async function commercial(w: World) {
 return (await c.admin.query("SELECT (SELECT jsonb_agg(v ORDER BY v.id) FROM app.variation_revision v WHERE tenant_id=$1) revisions,(SELECT jsonb_agg(o ORDER BY o.variation_id) FROM app.extra_origin o WHERE tenant_id=$1) origins,(SELECT jsonb_agg(s ORDER BY s.id) FROM app.extra_approval_step_fact s WHERE tenant_id=$1) approvals,(SELECT jsonb_agg(l ORDER BY l.id) FROM app.extra_duplicate_link l WHERE tenant_id=$1) links", [w.w.p.tenantId])).rows[0];
}
it("dismissal is exact, append-only and reversible; replay is inert and export keeps distinct approved lines", async () => {
 const w = await world(c), [a,b] = await pair(w), session = await sessionFor(w);
 const group = (await agreement(w)).groups[0]!, input = disposition(group), before = await commercial(w);
 const run = async (raw: unknown) => resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,raw);
 const result = await run(input), written = await facts(w);
 expect(await run(input)).toEqual(result); expect(await facts(w)).toEqual(written);
 expect(await code(run({ ...input, reasonCode: "different_location" }))).toBe("COMMAND_CONFLICT");
 expect(await commercial(w)).toEqual(before); expect((await agreement(w)).groups).toEqual([]);
 await run(disposition(group,{ disposition: "reopen", reasonCode: "review_changed" }));
 expect((await agreement(w)).groups).toHaveLength(1); expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 await run(disposition(group)); expect((await agreement(w)).groups).toEqual([]);
 await w.exported();
 const lines = (await w.repo.read(w.ctx,w.session,w.s.jobId)).exports.flatMap(x=>x.artifact.lines);
 expect(lines.filter(x=>x.extraId===a)).toHaveLength(1); expect(lines.filter(x=>x.extraId===b)).toHaveLength(1);
 for (const sql of ["UPDATE app.extra_duplicate_disposition SET disposition='reopen' WHERE tenant_id=$1", "DELETE FROM app.extra_duplicate_disposition WHERE tenant_id=$1"]) {
  await expect(ownerTx(c,w.w.p.tenantId,db=>db.$client.query(sql,[w.w.p.tenantId]))).rejects.toBeDefined();
 }
 await expect(withTenant(c.runtime,w.ctx,db=>db.$client.query("INSERT INTO app.extra_duplicate_disposition(tenant_id) VALUES($1)",[w.w.p.tenantId]))).rejects.toMatchObject({ code: "42501" });
},120000);
it("table owner cannot truncate append-only duplicate dispositions and all rows remain", async () => {
 const w = await world(c); await pair(w);
 const group = (await agreement(w)).groups[0]!, session = await sessionFor(w);
 await resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,disposition(group));
 const rows = () => c.admin.query("SELECT * FROM app.extra_duplicate_disposition ORDER BY tenant_id,id").then(result => result.rows);
 const before = await rows();
 expect(before.some(row => row.tenant_id === w.w.p.tenantId)).toBe(true);
 await expect(ownerTx(c,w.w.p.tenantId,async db => {
  const actor = (await db.$client.query("SELECT current_user AS actor, pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid='app.extra_duplicate_disposition'::regclass")).rows[0];
  expect(actor).toEqual({ actor: "jobguard_migration", owner: "jobguard_migration" });
  await db.$client.query("TRUNCATE app.extra_duplicate_disposition");
 })).rejects.toMatchObject({ code: "55000", message: "commercial revisions and snapshots are immutable" });
 expect(await rows()).toEqual(before);
 expect((await agreement(w)).groups).toEqual([]);
},120000);
it("refuses reporters, pricers, forged actor, foreign tenant, uncovered and wrong roles, with no facts or receipts",async()=>{
 const w=await world(c); const [a]=await pair(w); const group=(await read(w)).groups[0]!;
 for(const [actor, expected] of [[w.w.members.surveyor.member,"SELF_DISMISSAL"],[w.w.members.operative.member,"PERMISSION_DENIED"],[w.w.members.owner.member,"PERMISSION_DENIED"],[w.w.members.finance.member,"PERMISSION_DENIED"],[w.w.otherSupervisor.member,"PERMISSION_DENIED"]] as const) {
  const session=await sessionFor(w,actor), before=await facts(w);
  expect(await code(resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,disposition(group)))).toBe(expected); expect(await facts(w)).toEqual(before);
 }
 const own = await new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member),direct(w.w,w.w.members.supervisor,{jobId:w.s.jobId,sorItem:{versionId:w.w.demo.sorVersionId,code:"CLEAR-GUTTER"}}));
 expect(own.variationId).not.toBe(a);
 const session=await sessionFor(w), current=(await read(w)).groups[0]!, before=await facts(w);
 expect(await code(resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,disposition(current)))).toBe("SELF_DISMISSAL");
 expect(await code(resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,{...disposition(current),actorMembershipId:w.w.members.commercial_manager.member.membershipId}))).toBe("INVALID_COMMAND");
 expect(await code(resolveExtraDuplicateCandidates(c.runtime,w.ctx,randomUUID(),w.s.jobId,disposition(current)))).toBe("PERMISSION_DENIED");
 const other=await world(c), foreign=await sessionFor(other);
 expect(await code(resolveExtraDuplicateCandidates(c.runtime,await ctxOf(foreign),foreign,w.s.jobId,disposition(current)))).toBe("PERMISSION_DENIED");
 expect(await code(resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,other.s.jobId,disposition(current)))).toBe("PERMISSION_DENIED");
 expect(await facts(w)).toEqual(before);
},120000);
it("revision changes and a new extra racing dismissal raise the group again and keep export refused",async()=>{
 const w=await world(c), [a]=await pair(w), session=await sessionFor(w);
 const run=async(raw:unknown)=>resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,raw);
 const group=(await agreement(w)).groups[0]!; await run(disposition(group));
 await fixtureRevise(c, new ExtraApprovalRepository(c.runtime), await testActorContext(c.admin, w.ctx, w.w.members.surveyor.member), w.w.members.surveyor.member, { commandId:randomUUID(),jobId:w.s.jobId,extraId:a,netPence:339 });
 const revised=(await agreement(w)).groups[0]!; expect(revised.fingerprint).not.toBe(group.fingerprint);
 expect(await code(run(disposition(group)))).toBe("STALE_REVISION"); expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 const input=disposition(revised);
 const raising=new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, w.w.members.operative.member),direct(w.w,w.w.members.operative,{jobId:w.s.jobId,sorItem:{versionId:w.w.demo.sorVersionId,code:"CLEAR-GUTTER"}}));
 const results=await Promise.allSettled([run(input),raising]); expect(results[1]!.status).toBe("fulfilled");
 if(results[0]!.status==="rejected") expect((results[0] as PromiseRejectedResult).reason.code).toBe("STALE_REVISION");
 const current=(await agreement(w)).groups[0]!; expect(current.extras).toHaveLength(3); expect(current.fingerprint).not.toBe(revised.fingerprint);
 expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
},120000);
it("dismisses one group only; every other group still refuses export and concurrent replays create one fact",async()=>{
 const w=await world(c); await pair(w);
 // Another independent code forms a separate group, using the same real capture command.
 const codeRow=(await c.admin.query("SELECT code FROM app.sor_item WHERE tenant_id=$1 AND version_id=$2 AND code<>'CLEAR-GUTTER' ORDER BY code LIMIT 1",[w.w.p.tenantId,w.w.demo.sorVersionId])).rows[0]!;
 for(let n=0;n<2;n++) await new ExtraRepository(c.runtime).raiseExtra(await testActorContext(c.admin, w.ctx, w.w.members.operative.member),direct(w.w,w.w.members.operative,{jobId:w.s.jobId,sorItem:{versionId:w.w.demo.sorVersionId,code:codeRow.code}}));
 const groups=(await agreement(w)).groups; expect(groups).toHaveLength(2);
 const session=await sessionFor(w), input=disposition(groups[0]!), before=await facts(w);
 const run=async()=>resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,input);
 const [left,right]=await Promise.all([run(),run()]); expect(left).toEqual(right);
 const after=await facts(w); expect(Number(after.facts)-Number(before.facts)).toBe(1); expect(Number(after.receipts)-Number(before.receipts)).toBe(1); expect(Number(after.audits)-Number(before.audits)).toBe(1);
 expect((await agreement(w)).groups.map(g=>g.id)).toEqual([groups[1]!.id]); expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
},120000);

it("independent surveyors and commercial managers may dismiss with a covering grant",async()=>{
 const w=await world(c);await pair(w);const group=(await read(w)).groups[0]!;
 const independent=await invite(c,w.w,"surveyor",{kind:"team",id:w.w.demo.teamId});
 for(const actor of [independent.member,w.w.members.commercial_manager.member]){
  const session=await sessionFor(w,actor);
  await resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,disposition(group));
  expect((await agreement(w)).groups).toEqual([]);
  await resolveExtraDuplicateCandidates(c.runtime,await ctxOf(session),session,w.s.jobId,disposition(group,{disposition:"reopen",reasonCode:"review_changed"}));
  expect((await agreement(w)).groups).toHaveLength(1);
 }
},120000);

// LATER-SAFETY-51: exercise the SQL boundary directly; the HTTP schema is not authority.
it("refuses disposition/reason mismatches without changing receipts, facts, audit or export eligibility", async () => {
 const w = await world(c); await pair(w);
 const session = await sessionFor(w), group = (await agreement(w)).groups[0]!;
 const before = await facts(w), history = await commercial(w);
 for (const [kind, reasonCode] of [["not_duplicates", "review_changed"], ["reopen", "different_work"], ["reopen", "different_location"]]) {
  const input = disposition(group, { disposition: kind, reasonCode });
  // LP-6d: the direct SQL call runs in the session's own bound request, so the writer (not the binding) refuses.
  await expect(withTenant(c.runtime, await ctxOf(session), db => db.$client.query(
   "SELECT app.extra_duplicate_resolve($1,$2,$3::jsonb)", [session, w.s.jobId, JSON.stringify(input)]
  ))).rejects.toMatchObject({ code: "23514", message: "INVALID_COMMAND" });
  expect(await facts(w)).toEqual(before); expect(await commercial(w)).toEqual(history);
  expect((await agreement(w)).groups).toEqual([group]);
  expect(await code(w.exported())).toBe("BILLING_DUPLICATES_UNRESOLVED");
 }
}, 120000);

it("accepts both distinct-work reasons and review-changed reopening through the SQL writer", async () => {
 const w = await world(c); await pair(w);
 const session = await sessionFor(w), group = (await agreement(w)).groups[0]!;
 for (const reasonCode of ["different_work", "different_location"]) {
  await resolveExtraDuplicateCandidates(c.runtime, await ctxOf(session),session, w.s.jobId, disposition(group, { reasonCode }));
  expect((await agreement(w)).groups).toEqual([]);
  await resolveExtraDuplicateCandidates(c.runtime, await ctxOf(session),session, w.s.jobId,
   disposition(group, { disposition: "reopen", reasonCode: "review_changed" }));
  expect((await agreement(w)).groups).toEqual([group]);
 }
}, 120000);

it("begins the registered duplicate command with repository-style input", async () => {
 const w = await world(c); await pair(w);
 const group = (await agreement(w)).groups[0]!, input = disposition(group);
 const before = await facts(w);
 const actor = w.w.members.supervisor.member.membershipId;
 const content = { actor, job: w.s.jobId, body: input };
 // 0729 registers ResolveDuplicateCandidates, so a begin-only probe now claims; LP-6c (0723) requires the
 // request to be bound to the acting supervisor, as on main.
 await expect(withTenant(c.admin, await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), async db => {
  await db.$client.query("SET LOCAL ROLE jobguard_migration");
  await db.$client.query("SAVEPOINT begin_probe");
  const result = await db.$client.query(
   "SELECT app.begin_command($1,$2,'ResolveDuplicateCandidates',$3,$4::jsonb,'{}'::jsonb,$5::jsonb) claim",
   ["repository-command.v1", input.commandId, `duplicate-disposition:${w.s.jobId}:${input.commandId}`,
    JSON.stringify({ tenantId: w.w.p.tenantId, actorMembershipId: actor, subjectType: "job", subjectRef: w.s.jobId }),
    JSON.stringify({ version: "repository-command.v1", actorMembershipId: actor, input: content, legacyJson: JSON.stringify(content) })]
  );
  // A begin-only probe must not commit an unfinished receipt.
  await db.$client.query("ROLLBACK TO SAVEPOINT begin_probe");
  return result.rows[0]!.claim;
 })).resolves.toMatchObject({ kind: "claim" });
 expect(await facts(w)).toEqual(before);
}, 120000);

it("completes only the exact fresh disposition fact after a processing receipt", async () => {
 const w = await world(c); await pair(w);
 const group = (await agreement(w)).groups[0]!, input = disposition(group);
 const actor = w.w.members.supervisor.member.membershipId, fact = randomUUID();
 const content = { actor, job: w.s.jobId, body: input };
 // LP-6c (0723) requires the request to be bound to the acting supervisor, as the begin probe above.
 await withTenant(c.admin, await testActorContext(c.admin, w.ctx, w.w.members.supervisor.member), async db => {
  await db.$client.query("SET LOCAL ROLE jobguard_migration");
  await db.$client.query(
   "SELECT app.begin_command('repository-command.v1',$1,'ResolveDuplicateCandidates',$2,$3::jsonb,'{}'::jsonb,$4::jsonb)",
   [input.commandId, `duplicate-disposition:${w.s.jobId}:${input.commandId}`,
    JSON.stringify({ tenantId: w.w.p.tenantId, actorMembershipId: actor, subjectType: "job", subjectRef: w.s.jobId }),
    JSON.stringify({ version: "repository-command.v1", actorMembershipId: actor, input: content, legacyJson: JSON.stringify(content) })]
  );
  expect((await db.$client.query("SELECT status FROM app.command_receipt WHERE tenant_id=$1 AND command_id=$2", [w.w.p.tenantId, input.commandId])).rows[0]).toEqual({ status: "processing" });
  await db.$client.query("SAVEPOINT absent_effect");
  await expect(db.$client.query("SELECT app.complete_command($1,'{}'::jsonb)", [input.commandId])).rejects.toMatchObject({ code: "23514" });
  await db.$client.query("ROLLBACK TO SAVEPOINT absent_effect");
  await db.$client.query("RELEASE SAVEPOINT absent_effect");
  await db.$client.query(`INSERT INTO app.extra_duplicate_disposition(tenant_id,id,job_id,command_id,actor_membership_id,group_id,snapshot,fingerprint,disposition,reason_code,sequence)
   SELECT $1,$2,$3,$4,$5,x.group_id,x.snapshot,$7,$8,$9,1 FROM app.extra_duplicate_groups($1,$3) x WHERE x.group_id=$6`,
   [w.w.p.tenantId, fact, w.s.jobId, input.commandId, actor, group.id, group.fingerprint, input.disposition, input.reasonCode]);
  const result = (await db.$client.query("SELECT app.complete_command($1,$2::jsonb) result", [input.commandId, JSON.stringify({ id: randomUUID() })])).rows[0]!.result;
  expect(result).toEqual({ version: "duplicate-disposition-result.v1", factId: fact, groupId: group.id, fingerprint: group.fingerprint, disposition: input.disposition });
  expect((await db.$client.query("SELECT status,result FROM app.command_receipt WHERE tenant_id=$1 AND command_id=$2", [w.w.p.tenantId, input.commandId])).rows[0]).toEqual({ status: "succeeded", result });
 });
}, 120000);

it("the checked writer creates a lifecycle claim and one command audit, and replays the stored result", async () => {
 const w = await world(c); await pair(w);
 const group = (await agreement(w)).groups[0]!, input = disposition(group), session = await sessionFor(w);
 const before = await facts(w);
 const result = await resolveAs(w, session, w.s.jobId, input);
 const rows = (await c.admin.query(`SELECT r.status,r.result,l.version,l.significant_input FROM app.command_receipt r
  JOIN app.command_lifecycle_claim l USING(tenant_id,command_id) WHERE r.tenant_id=$1 AND r.command_id=$2`, [w.w.p.tenantId, input.commandId])).rows;
 expect(rows).toHaveLength(1);
 expect(rows[0]).toMatchObject({ status: "succeeded", result, version: "repository-command.v1", significant_input: { input: { body: input } } });
 const after = await facts(w);
 expect(Number(after.audits)-Number(before.audits)).toBe(1);
 expect(await resolveAs(w, session, w.s.jobId, input)).toEqual(result);
 expect(await facts(w)).toEqual(after);
}, 120000);

it("replays pre-lifecycle receipts with their historical digest and refuses changed payloads", async () => {
 const w = await world(c); await pair(w);
 const group = (await agreement(w)).groups[0]!, input = disposition(group), session = await sessionFor(w);
 const actor = w.w.members.supervisor.member.membershipId, fact = randomUUID();
 const stored = { version: "duplicate-disposition-result.v1", factId: fact, groupId: group.id, fingerprint: group.fingerprint, disposition: input.disposition };
 await ownerTx(c, w.w.p.tenantId, async db => {
  await db.$client.query(`INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,actor_membership_id,result,completed_at)
   VALUES($1,$2,'ResolveDuplicateCandidates',$3,app.final_lock_hash(jsonb_build_object('actor',$4::uuid,'job',$5::uuid,'body',$6::jsonb)),'succeeded',$4,$7::jsonb,clock_timestamp())`,
   [w.w.p.tenantId, input.commandId, `duplicate-disposition:${w.s.jobId}:${input.commandId}`, actor, w.s.jobId, JSON.stringify(input), JSON.stringify(stored)]);
  await db.$client.query(`INSERT INTO app.extra_duplicate_disposition(tenant_id,id,job_id,command_id,actor_membership_id,group_id,snapshot,fingerprint,disposition,reason_code,sequence)
   SELECT $1,$2,$3,$4,$5,x.group_id,x.snapshot,$7,$8,$9,1 FROM app.extra_duplicate_groups($1,$3) x WHERE x.group_id=$6`,
   [w.w.p.tenantId, fact, w.s.jobId, input.commandId, actor, group.id, group.fingerprint, input.disposition, input.reasonCode]);
 });
 const before = await facts(w);
 expect(await resolveAs(w, session, w.s.jobId, input)).toEqual(stored);
 expect(await code(resolveAs(w, session, w.s.jobId, { ...input, reasonCode: "different_location" }))).toBe("COMMAND_CONFLICT");
 expect(await facts(w)).toEqual(before);
 expect((await c.admin.query("SELECT count(*)::integer n FROM app.command_lifecycle_claim WHERE tenant_id=$1 AND command_id=$2", [w.w.p.tenantId, input.commandId])).rows[0]).toEqual({ n: 0 });
}, 120000);

// 0807 (#1186 round-6 P2-3): a link names the candidate group on screen. A tab still showing the group before another surveyor revised one member
// cannot dismiss that member's new, unseen request; once the screen is refreshed the same link goes through.
it("0807 a link made against a stale duplicate group is STALE_REVISION and leaves the new request pending; the fresh group links", async () => {
 const w = await world(c), [a, b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime), supervisor = w.w.members.supervisor.member;
 const shown = (await read(w)).groups.find(g => g.extras.some(x => x.extraId === a))!;
 expect(shown.extras.map(x => x.extraId).sort()).toEqual([a, b].sort());
 const revised = await fixtureRevise(c, approvals, await testActorContext(c.admin, w.ctx, w.w.members.surveyor.member), w.w.members.surveyor.member, { commandId: randomUUID(), jobId: w.s.jobId, extraId: a, netPence: 339 });
 const outcomes = async () => (await c.admin.query("SELECT kind FROM app.extra_approval_outcome WHERE request_id=$1", [String(revised.requestId)])).rows;
 const bound = (group: { id: string; fingerprint: string }, canonicalId = b) => ({ version: "mark-duplicate.v2", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: a, canonicalId, groupId: group.id, fingerprint: group.fingerprint });
 const stale = bound(shown);
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, stale))).toBe("STALE_REVISION");
 expect(await outcomes()).toEqual([]);
 expect((await c.admin.query("SELECT count(*)::int n FROM app.extra_duplicate_link WHERE job_id=$1", [w.s.jobId])).rows[0]!.n).toBe(0);
 expect((await c.admin.query("SELECT count(*)::int n FROM app.command_receipt WHERE command_id=$1", [stale.commandId])).rows[0]!.n).toBe(0);
 const fresh = (await read(w)).groups.find(g => g.extras.some(x => x.extraId === a))!;
 expect(fresh.fingerprint).not.toBe(shown.fingerprint);
 // The group must hold both extras: a real extra on the job outside the group is refused the same way, and a malformed group is refused before the writer.
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, bound(fresh, w.s.extraId)))).toBe("STALE_REVISION");
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, { ...bound(fresh), fingerprint: "nope" }))).toBe("INVALID_COMMAND");
 const mark = bound(fresh), linked = await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, mark);
 expect(await approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, mark)).toEqual(linked);
 expect(await outcomes()).toEqual([{ kind: "duplicate" }]);
 expect((await read(w)).activeLinks.map(l => [l.duplicateId, l.canonicalId])).toEqual([[a, b]]);
}, 120000);

// 0807 pre-review: a group another tab marked "not duplicates" is no longer on anyone's screen, so a link naming it (same id, same fingerprint) is stale too.
it("0807 a link naming a group since marked not duplicates is STALE_REVISION and writes nothing", async () => {
 const w = await world(c), [a, b] = await pair(w), approvals = new ExtraApprovalRepository(c.runtime), supervisor = w.w.members.supervisor.member;
 const shown = (await read(w)).groups.find(g => g.extras.some(x => x.extraId === a))!, session = await sessionFor(w);
 await resolveExtraDuplicateCandidates(c.runtime, await ctxOf(session), session, w.s.jobId, disposition(shown));
 expect((await read(w)).groups).toEqual([]);
 const stale = { version: "mark-duplicate.v2", commandId: randomUUID(), jobId: w.s.jobId, duplicateId: a, canonicalId: b, groupId: shown.id, fingerprint: shown.fingerprint };
 expect(await code(approvals.markDuplicate(await testActorContext(c.admin, w.ctx, supervisor), supervisor, stale))).toBe("STALE_REVISION");
 expect((await c.admin.query("SELECT count(*)::int n FROM app.extra_duplicate_link WHERE job_id=$1", [w.s.jobId])).rows[0]!.n).toBe(0);
 expect((await c.admin.query("SELECT count(*)::int n FROM app.command_receipt WHERE command_id=$1", [stale.commandId])).rows[0]!.n).toBe(0);
}, 120000);
