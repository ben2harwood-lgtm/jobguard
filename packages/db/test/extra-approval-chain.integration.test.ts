import { priceV2, reviseV2, fixturePrice, fixtureRevise, fixtureDecideLatest } from "./extra-price-v2-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { evaluateExtraApprovalRequirement } from "@jobguard/core";
import { verifiedTenantContextForQueuedJob, ExtraApprovalRepository, ActionExecutor, withTenant, sha256Hex, canonicalJson, type VerifiedTenantContext } from "../src/index.js";
import { chainWorld, cluster, chain, command, reviseRules, submitted, approveInput, newToken, emailOf, newJob, raiseOn, sleep, demoRules, type Cluster, type ChainWorld } from "./extra-approval-chain-fixtures.js";

let c: Cluster, w: ChainWorld, ctx: VerifiedTenantContext, repo: ExtraApprovalRepository;
let tSlow = 0;
let slow: Awaited<ReturnType<typeof submitted>>;
const sup = () => w.members.supervisor.member, sup2 = () => w.supervisor2.member, surveyor = () => w.members.surveyor.member, owner = () => w.members.owner.member, cm = () => w.members.commercial_manager.member, client = () => w.members.client_approver.member;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));
const sql = async (text: string, args: unknown[] = []) => (await c.admin.query(text, args)).rows;
const outcome = async (request: string) => (await sql("SELECT kind,actor_kind,by_rule FROM app.extra_approval_outcome WHERE request_id=$1", [request]));
const lastEvent = async (extra: string) => (await sql("SELECT kind FROM app.extra_event WHERE variation_id=$1 ORDER BY sequence DESC LIMIT 1", [extra]))[0]?.kind as string;
const issue = (s: { jobId: string; requestId: string }, over: Record<string, unknown> = {}) => {
  const token = newToken();
  return emailOf(c, w, client().membershipId).then(async recipient => ({ token, recipient, run: async () => repo.issueClientApproval(await testActorContext(c.admin, ctx, surveyor()), surveyor(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId, approverMembershipId: client().membershipId, recipient, linkToken: token, expiresAt: new Date(Date.now() + 3600_000), ...over }) }));
};
const decide = async (s: { jobId: string; requestId: string; hash: string; net: number }, token: string, email: string, over: Record<string, unknown> = {}, by = client()) =>
  repo.decideClientApproval(await testActorContext(c.admin, ctx, by), by, { version: "decide-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId, linkToken: token, email, revisionHash: s.hash, netPence: s.net, decision: "approve", fictionalRoleName: "Fictional Housing Approver", actualTesterReference: "tester:practice-ben", ...over });
/** An extra whose company steps are done so the client step is next (net 150000: supervisor, supervisor, client). */
async function atClientStep() {
  const s = await submitted(c, w, 150000);
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0)); await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(s, 1));
  return s;
}
beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); w = await chainWorld(c); ctx = await w.ctx; repo = new ExtraApprovalRepository(c.runtime);
  slow = await submitted(c, w, 40000); tSlow = Date.now(); // its one-minute step wait runs while the other tests run
}, 240_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

it("E5B-01 journey: price, submit, grant-filtered queue, company steps, owner-approved send, client approval as the client", async () => {
  const s = await submitted(c, w, 150000);
  expect(s.result).toMatchObject({ state: "awaiting_approval", requestRevision: 1, stepCount: 3 });
  const mine = (await repo.queue(await testActorContext(c.admin, ctx, sup()), sup().membershipId)).filter(x => x.request_id === s.requestId);
  expect(mine).toHaveLength(1); expect(mine[0]).toMatchObject({ lane: "mandatory", step_index: 0, step_role: "supervisor", escalated: false });
  expect((await repo.queue(await testActorContext(c.admin, ctx, surveyor()), surveyor().membershipId)).filter(x => x.request_id === s.requestId)).toEqual([]);
  expect((await repo.queue(await testActorContext(c.admin, ctx, w.otherSupervisor.member), w.otherSupervisor.member.membershipId)).filter(x => x.request_id === s.requestId)).toEqual([]);
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0));
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 1)))).toBe("REUSED_APPROVER");
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(s, 1));
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, cm()), cm(), approveInput(s, 2)))).toBe("CLIENT_STEP_REQUIRES_CLIENT");
  expect(await outcome(s.requestId)).toEqual([]);
  const i = await issue(s), sent = await i.run();
  const box = (await sql("SELECT status,adapter,recipient,action_type FROM app.action_outbox WHERE id=$1", [sent.outboxActionId]))[0];
  expect(box).toMatchObject({ status: "pending", adapter: "fake_email", action_type: "extra.client_approval_request.send" }); expect(box.recipient).toMatch(/\.invalid$/u);
  const view = await repo.clientApprovalView(await testActorContext(c.admin, ctx, client()), client(), { version: "client-approval-view.v1", jobId: s.jobId, requestId: s.requestId, linkToken: i.token, email: i.recipient });
  expect(view).toMatchObject({ netPence: 150000, revisionHash: s.hash, doneWithoutRequiredPreapproval: "not_derived" }); expect((view.companyApprovals as unknown[]).length).toBe(2);
  const cmd = randomUUID(), done = await decide(s, i.token, i.recipient, { commandId: cmd });
  expect(done).toMatchObject({ state: "approved", stepIndex: 2 });
  expect(await decide(s, i.token, i.recipient, { commandId: cmd })).toEqual(done);
  const facts = await sql("SELECT step_index,actor_kind,actor_membership_id,fictional_role_name,actual_tester_reference,approved_net_pence::int net FROM app.extra_approval_step_fact WHERE request_id=$1 ORDER BY step_index", [s.requestId]);
  expect(facts.map(f => f.actor_kind)).toEqual(["member", "member", "client_approver"]);
  expect(facts[2]).toMatchObject({ actor_membership_id: client().membershipId, fictional_role_name: "Fictional Housing Approver", actual_tester_reference: "tester:practice-ben", net: 150000 });
  expect(await outcome(s.requestId)).toEqual([{ kind: "approved", actor_kind: "client_approver", by_rule: false }]);
  expect(await lastEvent(s.extraId)).toBe("approved");
  expect(await sql("SELECT 1 FROM app.variation_approval WHERE variation_id=$1", [s.extraId])).toEqual([]); // never a contractor attestation
  expect((await sql("SELECT status FROM app.action_outbox WHERE id=$1", [sent.outboxActionId]))[0].status).toBe("pending"); // nothing was really sent
  expect(await sql("SELECT d.id FROM app.decision d LEFT JOIN app.decision_resolution r ON(r.tenant_id,r.decision_id)=(d.tenant_id,d.id) WHERE d.subject_ref LIKE $1 AND r.id IS NULL", [`${s.requestId}:%`])).toEqual([]);
  expect(await chain(c, w)).toBeTruthy();
}, 120_000);

it("E5B-02 stale revision, wrong hash/net, unpriced and replay semantics", async () => {
  const s = await submitted(c, w, 40000);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0, { revisionHash: "a".repeat(64) })))).toBe("HASH_MISMATCH");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0, { netPence: 40001 })))).toBe("HASH_MISMATCH");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0)))).toBe("ok"); // approved at 40000 by the supervisor
  const revise = await reviseV2(c, { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 60000 });
  const second = await repo.reviseExtra(await testActorContext(c.admin, ctx, surveyor()), surveyor(), revise);
  await fixtureDecideLatest(c, repo, await testActorContext(c.admin, ctx, surveyor()), surveyor(), s);
  expect(second).toMatchObject({ state: "awaiting_approval", requestRevision: 2, stepCount: 2 });
  expect(await repo.reviseExtra(await testActorContext(c.admin, ctx, surveyor()), surveyor(), revise)).toEqual(second); // replay returns the first answer
  expect(await code(repo.reviseExtra(await testActorContext(c.admin, ctx, surveyor()), surveyor(), { ...revise, basis: { ...revise.basis, netPence: 60001 } }))).toBe("COMMAND_CONFLICT"); // same command id, different content
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(s, 0)))).toBe("STALE_REVISION"); // revision 1 after 2 exists (even though it was decided)
  const s2 = { ...s, requestId: second.requestId as string, hash: second.revisionHash as string, net: 60000 };
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s2, 0)))).toBe("ok"); // Q04: same person can occupy the same slot on a new request revision
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(s2, 0)))).toBe("STEP_OUT_OF_ORDER");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s2, 1)))).toBe("REUSED_APPROVER"); // approved step 0 of the first version, may not fill step 1 of the next
  const bindings = await sql("SELECT logical_revision,source_kind FROM app.extra_approval_revision_binding WHERE variation_id=$1 ORDER BY logical_revision", [s.extraId]);
  expect(bindings).toEqual([{ logical_revision: 1, source_kind: "ordinary" }, { logical_revision: 2, source_kind: "ordinary" }]);
  const un = await submitted(c, w, null);
  expect(un.result).toMatchObject({ netPence: null, stepCount: 3 });
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), { ...approveInput({ ...un, net: 1 }, 0), netPence: 1 }))).toBe("HASH_MISMATCH");
  const row = (await sql("SELECT requirement,comparisons,net_pence FROM app.extra_approval_request WHERE id=$1", [un.requestId]))[0];
  expect(row.net_pence).toBeNull(); expect(row.requirement.clientRequired).toBe(true); expect(row.comparisons).toMatchObject({ withinProceedLimit: false, aboveClientThreshold: true, aboveClientBeforeWorkThreshold: true });
  expect(await sql("SELECT 1 FROM app.extra_approval_step_fact WHERE request_id=$1", [un.requestId])).toEqual([]);
});

it("LATER-SAFETY-49 reuses a succeeded legacy command-id receipt only for its person, request and step", async () => {
  const { beginRepositoryCommand, completeRepositoryCommand } = await import("../src/repository-command.js");
  const s = await submitted(c, w, 60000), first = approveInput(s, 0);
  const legacyKey = `extra-step:${s.requestId}:0:${first.commandId}`;
  // Seed the old key format through the real command lifecycle and guarded mutation.
  const approved = await withTenant(c.runtime, await testActorContext(c.admin, ctx, sup()), async db => {
    expect(await beginRepositoryCommand(db, { tenantId: ctx.tenantId, actorMembershipId: sup().membershipId,
      commandId: first.commandId, commandType: "ApproveExtraStep", semanticKey: legacyKey, jobId: s.jobId,
      legacyJson: canonicalJson({ type: "ApproveExtraStep", actor: sup().membershipId, content: {
        jobId: s.jobId, requestId: s.requestId, stepIndex: 0, hash: s.hash, net: s.net, reasonCode: null,
      } }),
    })).toEqual({ kind: "claim", decisionId: null, resolutionId: null, authorizationId: null });
    await db.$client.query("SELECT app.xa_approve($1,$2,$3,$4,0,$5,$6,false,NULL)", [s.jobId, s.requestId, first.commandId, sup().membershipId, s.hash, s.net]);
    return completeRepositoryCommand(db, first.commandId);
  });
  expect(approved).toMatchObject({ requestId: s.requestId, stepIndex: 0, state: "awaiting_approval" });
  expect(await sql("SELECT semantic_key,status FROM app.command_receipt WHERE command_id=$1", [first.commandId])).toEqual([{ semantic_key: legacyKey, status: "succeeded" }]);
  const replay = approveInput(s, 0);
  expect(replay.commandId).not.toBe(first.commandId);
  expect(await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), replay)).toEqual(approved);
  expect(await sql("SELECT command_id,semantic_key FROM app.command_receipt WHERE tenant_id=$1 AND starts_with(semantic_key,$2)", [ctx.tenantId, `extra-step:${s.requestId}:0:`])).toEqual([{ command_id: first.commandId, semantic_key: legacyKey }]);
  expect(await sql("SELECT step_index,command_id FROM app.extra_approval_step_fact WHERE request_id=$1", [s.requestId])).toEqual([{ step_index: 0, command_id: first.commandId }]);
  expect(await sql("SELECT 1 FROM app.command_receipt WHERE command_id=$1", [replay.commandId])).toEqual([]);
  // Same person, different step: do not return step zero's legacy receipt.
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 1)))).toBe("REUSED_APPROVER");
  expect(await sql("SELECT 1 FROM app.extra_approval_step_fact WHERE request_id=$1 AND step_index=1", [s.requestId])).toEqual([]);
  // Same person and step, different request: execute a new approval instead.
  const other = await submitted(c, w, 60000), next = approveInput(other, 0);
  expect(await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), next)).toMatchObject({ requestId: other.requestId, stepIndex: 0 });
  expect(await sql("SELECT semantic_key FROM app.command_receipt WHERE command_id=$1", [next.commandId])).toEqual([{ semantic_key: `extra-step:${other.requestId}:0:${sup().membershipId}` }]);
  expect(await sql("SELECT command_id FROM app.extra_approval_step_fact WHERE request_id=$1 AND step_index=0", [other.requestId])).toEqual([{ command_id: next.commandId }]);
});

it("LATER-SAFETY-49 refuses another step after a legacy rejection with an unknown step", async () => {
  const { ownerTx, receipt, terminalizeFixtureReceipt } = await import("./extra-fixtures.js");
  const s = await submitted(c, w, 60000), rejectedCommand = randomUUID();
  // Historical owner fixture: keep all receipt/fact guards enabled. Old rejection
  // results did not name their step; do not rewrite a managed command's result.
  await ownerTx(c, ctx.tenantId, async db => {
    await receipt(db, ctx.tenantId, s.jobId, s.extraId, sup().membershipId, "RejectExtra", rejectedCommand,
      { semanticKey: `extra-step:${s.requestId}:0:${rejectedCommand}` });
    await db.$client.query("INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,reason_code,actor_kind,actor_membership_id,command_id) VALUES($1,$2,$3,$4,$5,'rejected','price_not_agreed','member',$6,$7)",
      [ctx.tenantId, randomUUID(), s.jobId, s.extraId, s.requestId, sup().membershipId, rejectedCommand]);
    await db.$client.query("SELECT app.xa_event($1,$2,$3,'rejected',b.variation_revision_id,'price_not_agreed',$5,$6) FROM app.extra_approval_request q JOIN app.extra_approval_revision_binding b ON(b.tenant_id,b.id)=(q.tenant_id,q.binding_id) WHERE q.tenant_id=$1 AND q.id=$4",
      [ctx.tenantId, s.jobId, s.extraId, s.requestId, rejectedCommand, sup().membershipId]);
    await db.$client.query("SELECT app.xa_resolve_decision($1,$2,0,'rejected',$3)", [ctx.tenantId, s.requestId, sup().membershipId]);
    await terminalizeFixtureReceipt(db, ctx.tenantId, rejectedCommand, { requestId: s.requestId, state: "rejected" });
  });
  expect(await sql("SELECT status,result->>'stepIndex' step_index FROM app.command_receipt WHERE command_id=$1", [rejectedCommand])).toEqual([{ status: "succeeded", step_index: null }]);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 1)))).toBe("ALREADY_DECIDED");
  // A rejection closes its request. A new revision of the SAME extra is the
  // reachable path to another step; the old rejection must still separate people.
  const revised = await fixtureRevise(c, repo, await testActorContext(c.admin, ctx, surveyor()), surveyor(), { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 60001 });
  const next = { ...s, requestId: revised.requestId as string, hash: revised.revisionHash as string, net: 60001 };
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(next, 0));
  const attempt = approveInput(next, 1);
  // On 0634 alone NULL <> 1 is NULL, so this incorrectly returns approved.
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), attempt))).toBe("REUSED_APPROVER");
  expect(await sql("SELECT step_index,actor_membership_id FROM app.extra_approval_step_fact WHERE request_id=$1", [next.requestId])).toEqual([{ step_index: 0, actor_membership_id: sup2().membershipId }]);
  expect(await outcome(next.requestId)).toEqual([]);
  expect(await sql("SELECT 1 FROM app.command_receipt WHERE command_id=$1", [attempt.commandId])).toEqual([]);
});

it("E5B-03 thresholds exact at pence equality, SQL snapshot equals the pure evaluator", async () => {
  const doc = demoRules, hash = sha256Hex(JSON.stringify(doc));
  for (const net of [1, 25000, 25001, 49999, 50000, 50001, 99999, 100000, 100001, 149999, 150000, 150001, null]) {
    const sqlSnap = (await sql("SELECT app.xa_requirement($1::jsonb,$2::bigint) r", [JSON.stringify(doc), net]))[0].r;
    const pure = evaluateExtraApprovalRequirement({ version: "extra-approval-input.v1", ruleVersionId: randomUUID(), ruleDocumentHash: hash, clientContractVersionId: randomUUID(), rules: doc,
      revision: { id: randomUUID(), hash: "b".repeat(64), net: net === null ? null : { pence: net, currency: "GBP" } } });
    const companyRoles = (sqlSnap.steps as { role: string; kind: string }[]).filter(x => x.role !== "client_approver").map(x => x.role);
    expect(companyRoles, `net ${net}`).toEqual(pure.companySteps.map(x => x.role));
    expect(sqlSnap.comparisons, `net ${net}`).toEqual(pure.comparisons);
  }
  expect((await sql("SELECT app.xa_requirement($1::jsonb,100000) r", [JSON.stringify(doc)]))[0].r.clientRequired).toBe(false);
  expect((await sql("SELECT app.xa_requirement($1::jsonb,100001) r", [JSON.stringify(doc)]))[0].r.clientRequired).toBe(true);
  expect((await sql("SELECT app.xa_requirement($1::jsonb,NULL) r", [JSON.stringify(doc)]))[0].r.steps).toHaveLength(3); // last band + client
});

it("E5B-04 refused approvers: self, wrong role, grant not covering the job, revoked member, out of order", async () => {
  const mine = await submitted(c, w, 40000, "supervisor"); // the supervisor raised it
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(mine, 0)))).toBe("SELF_APPROVAL");
  const s = await submitted(c, w, 150000);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 1)))).toBe("STEP_OUT_OF_ORDER");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, surveyor()), surveyor(), approveInput(s, 0)))).toBe("PERMISSION_DENIED"); // not the step's role, no escalation
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, w.otherSupervisor.member), w.otherSupervisor.member, approveInput(s, 0)))).toBe("PERMISSION_DENIED"); // grant is on another team
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, w.members.operative.member), w.members.operative.member, approveInput(s, 0)))).toBe("PERMISSION_DENIED");
  const gone = await (async () => { const a = (await import("./site-extra-fixtures.js")).invite; return a(c, w, "supervisor", { kind: "team", id: w.demo.teamId }); })();
  await command(c, w, { kind: "grant.revoke", grantId: gone.grant });
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, gone.member), gone.member, approveInput(s, 0)))).toBe("PERMISSION_DENIED"); // revoked
  expect(await sql("SELECT 1 FROM app.extra_approval_step_fact WHERE request_id=$1", [s.requestId])).toEqual([]);
  expect(await code(repo.approveExtraStep({ tenantId: randomUUID() } as VerifiedTenantContext, sup(), approveInput(s, 0)))).not.toBe("ok");
});

it("E5B-05 races: approve vs withdraw gives one effect; two approvers on one step give one fact", async () => {
  const a = await submitted(c, w, 40000);
  const raceA = await Promise.allSettled([repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(a, 0)), repo.withdrawExtra(await testActorContext(c.admin, ctx, sup2()), sup2(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: a.jobId, extraId: a.extraId, reasonCode: "not_done" })]);
  expect(raceA.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect((raceA.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("ALREADY_DECIDED");
  expect(await outcome(a.requestId)).toHaveLength(1);
  const events = (await sql("SELECT kind FROM app.extra_event WHERE variation_id=$1 AND kind IN('approved','withdrawn')", [a.extraId])).length; expect(events).toBe(1);
  const b = await submitted(c, w, 40000);
  const raceB = await Promise.allSettled([repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(b, 0)), repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(b, 0))]);
  expect(raceB.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect((raceB.find(r => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("ALREADY_DECIDED");
  expect(await sql("SELECT 1 FROM app.extra_approval_step_fact WHERE request_id=$1 AND step_index=0", [b.requestId])).toHaveLength(1);
});

it("E5B-06 client approval refusals: forged, expired, revoked, replaced, other email, other person, other extra, replayed, revoked member", async () => {
  const s = await atClientStep(), i = await issue(s); await i.run();
  expect(await code(decide(s, newToken(), i.recipient))).toBe("LINK_INVALID"); // forged
  expect(await code(decide(s, i.token, i.recipient, {}, w.client2.member))).toBe("LINK_INVALID"); // someone else's link
  expect(await code(decide(s, i.token, "someone.else@fictional.invalid"))).toBe("EMAIL_MISMATCH");
  expect(await code(decide(s, i.token, i.recipient, { jobId: w.otherJob }))).toBe("NOT_FOUND"); // not this link's extra
  expect(await code(decide(s, i.token, i.recipient, { revisionHash: "c".repeat(64) }))).toBe("HASH_MISMATCH");
  expect(await code(decide(s, i.token, i.recipient, { decision: "reject" }))).toBe("INVALID_COMMAND"); // a rejection needs a reason
  expect(await sql("SELECT 1 FROM app.extra_client_link_closure c JOIN app.extra_client_link k ON(k.tenant_id,k.id)=(c.tenant_id,c.link_id) WHERE k.request_id=$1", [s.requestId])).toEqual([]); // every refusal left no closure
  expect(await code(decide(s, i.token, i.recipient))).toBe("ok");
  expect(await code(decide(s, i.token, i.recipient))).toBe("LINK_REPLAYED"); // new command id, same link
  const r = await atClientStep(), j = await issue(r), sent = await j.run();
  await repo.revokeClientApproval(await testActorContext(c.admin, ctx, owner()), owner(), { version: "revoke-client-approval.v1", commandId: randomUUID(), jobId: r.jobId, linkId: sent.linkId });
  expect(await code(decide(r, j.token, j.recipient))).toBe("LINK_REVOKED");
  expect((await sql("SELECT status FROM app.action_outbox WHERE id=$1", [sent.outboxActionId]))[0].status).toBe("cancelled");
  const q = await atClientStep(), first = await (await issue(q)).run(), again = await issue(q), second = await again.run();
  expect(second.replacedOutboxIds).toEqual([first.outboxActionId]);
  expect((await sql("SELECT status FROM app.action_outbox WHERE id=$1", [first.outboxActionId]))[0].status).toBe("cancelled");
  expect(await sql("SELECT kind FROM app.extra_client_link_closure WHERE link_id=$1", [first.linkId])).toEqual([{ kind: "replaced" }]);
  expect(await code(decide(q, again.token, again.recipient))).toBe("ok");
  const e = await atClientStep(), soon = await issue(e, { expiresAt: new Date(Date.now() + 1500) }); await soon.run(); await sleep(1700);
  expect(await code(decide(e, soon.token, soon.recipient))).toBe("LINK_EXPIRED");
  expect(await code(repo.clientApprovalView(await testActorContext(c.admin, ctx, client()), client(), { version: "client-approval-view.v1", jobId: e.jobId, requestId: e.requestId, linkToken: soon.token, email: soon.recipient }))).toBe("LINK_EXPIRED");
  const k = await atClientStep(), live = await issue(k); await live.run();
  await command(c, w, { kind: "grant.revoke", grantId: w.members.client_approver.grant });
  expect(await code(decide(k, live.token, live.recipient))).toBe("PERMISSION_DENIED");
  // A revoked client can no longer read the description, price or approval history through the still-open link.
  expect(await code(repo.clientApprovalView(await testActorContext(c.admin, ctx, client()), client(), { version: "client-approval-view.v1", jobId: k.jobId, requestId: k.requestId, linkToken: live.token, email: live.recipient }))).toBe("PERMISSION_DENIED");
  expect(await sql("SELECT 1 FROM app.extra_approval_outcome WHERE request_id=$1", [k.requestId])).toEqual([]);
});

it("E5B-07 the send is owner-only and exact", async () => {
  const s = await atClientStep();
  const notOwner = await issue(s); expect(await code(repo.issueClientApproval(await testActorContext(c.admin, ctx, sup()), sup(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId, approverMembershipId: client().membershipId, recipient: notOwner.recipient, linkToken: notOwner.token, expiresAt: new Date(Date.now() + 3600_000) }))).toBe("PERMISSION_DENIED");
  expect(await code((await issue(s, { recipient: "real.person@example.com" })).run())).toBe("INVALID_COMMAND"); // practice recipients are .invalid only
  expect(await code((await issue(s, { approverMembershipId: w.client2.member.membershipId })).run())).toBe("PERMISSION_DENIED"); // approver's stored email is not the recipient
  const early = await submitted(c, w, 150000);
  expect(await code((await issue(early)).run())).toBe("STEP_OUT_OF_ORDER"); // company steps first
  expect(await sql("SELECT 1 FROM app.extra_client_link WHERE request_id=ANY($1)", [[s.requestId, early.requestId]])).toEqual([]);
  expect(await sql("SELECT 1 FROM app.action_outbox WHERE action_type='extra.client_approval_request.send' AND recipient LIKE 'real.person%'")).toEqual([]);
});

it("E5B-08 withdraw (covered supervisory roles), reject, and duplicate", async () => {
  const s = await submitted(c, w, 40000), w2 = { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, reasonCode: "not_done" };
  expect(await code(repo.withdrawExtra(await testActorContext(c.admin, ctx, w.members.operative.member), w.members.operative.member, w2))).toBe("PERMISSION_DENIED");
  expect(await code(repo.withdrawExtra(await testActorContext(c.admin, ctx, w.members.owner.member), w.members.owner.member, { ...w2, commandId: randomUUID() }))).toBe("PERMISSION_DENIED"); // Q11: owner is not a covered withdrawer
  expect(await code(repo.withdrawExtra(await testActorContext(c.admin, ctx, sup()), sup(), w2))).toBe("ok");
  expect(await outcome(s.requestId)).toEqual([{ kind: "withdrawn", actor_kind: "member", by_rule: false }]);
  expect(await code(repo.withdrawExtra(await testActorContext(c.admin, ctx, sup()), sup(), { ...w2, commandId: randomUUID() }))).toBe("ALREADY_DECIDED");
  const d1 = await submitted(c, w, 40000), d2 = await submitted(c, w, 40000);
  const mark = { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: d1.jobId, duplicateId: d1.extraId, canonicalId: d1.extraId };
  expect(await code(repo.markDuplicate(await testActorContext(c.admin, ctx, sup()), sup(), mark))).toBe("NOT_FOUND"); // itself
  const other = await raiseOn(c, w, d1.jobId, "operative");
  expect(await code(repo.markDuplicate(await testActorContext(c.admin, ctx, w.members.operative.member), w.members.operative.member, { ...mark, commandId: randomUUID(), canonicalId: other }))).toBe("PERMISSION_DENIED");
  expect(await code(repo.markDuplicate(await testActorContext(c.admin, ctx, sup()), sup(), { ...mark, commandId: randomUUID(), canonicalId: other }))).toBe("ok");
  expect(await lastEvent(d1.extraId)).toBe("duplicate"); expect(await outcome(d1.requestId)).toEqual([{ kind: "duplicate", actor_kind: "member", by_rule: false }]);
  expect(await sql("SELECT kind FROM app.extra_duplicate_link WHERE duplicate_id=$1", [d1.extraId])).toEqual([{ kind: "link" }]);
  expect(await code(repo.markDuplicate(await testActorContext(c.admin, ctx, sup()), sup(), { ...mark, commandId: randomUUID(), jobId: d2.jobId, duplicateId: d2.extraId, canonicalId: d1.extraId }))).toBe("NOT_FOUND"); // different job
  const rej = await submitted(c, w, 40000);
  expect(await code(repo.rejectExtra(await testActorContext(c.admin, ctx, sup()), sup(), { ...approveInput(rej, 0), version: "reject-extra.v1", reasonCode: "Not Valid" }))).toBe("INVALID_COMMAND");
  await repo.rejectExtra(await testActorContext(c.admin, ctx, sup()), sup(), { ...approveInput(rej, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
  expect(await lastEvent(rej.extraId)).toBe("rejected");
  expect(await chain(c, w)).toBeTruthy();
});

it("E5B-09 Standard F: runtime reads only, routines re-check the actor, helpers are not callable", async () => {
  const tables = ["extra_approval_request", "extra_approval_step_fact", "extra_approval_outcome", "extra_client_link", "extra_client_link_closure", "extra_escalation_fact"];
  for (const t of tables) {
    expect((await sql("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee='jobguard_runtime' AND table_schema='app' AND table_name=$1", [t]))).toEqual([{ privilege_type: "SELECT" }]);
    expect((await sql("SELECT r.rolname,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.relnamespace='app'::regnamespace AND c.relname=$1", [t]))[0]).toEqual({ rolname: "jobguard_migration", relrowsecurity: true, relforcerowsecurity: true });
    await expect(withTenant(c.runtime, ctx, db => db.$client.query(`DELETE FROM app.${t}`))).rejects.toMatchObject({ code: "42501" });
    await expect(withTenant(c.runtime, ctx, db => db.$client.query(`INSERT INTO app.${t}(tenant_id) VALUES($1)`, [w.p.tenantId]))).rejects.toMatchObject({ code: "42501" });
  }
  const s = await submitted(c, w, 40000);
  // A runtime caller who skips the repository (no processing receipt) or names someone else's receipt is refused by the routine itself.
  // LP-6d: each direct call runs in the named approver's own bound request, so the routine (not the binding) refuses.
  const supCtx = await testActorContext(c.admin, ctx, sup());
  await expect(withTenant(c.runtime, supCtx, db => db.$client.query("SELECT app.xa_approve($1,$2,$3,$4,0,$5,$6,false,NULL)", [s.jobId, s.requestId, randomUUID(), sup().membershipId, s.hash, s.net]))).rejects.toMatchObject({ message: "INVALID_COMMAND" });
  await expect(withTenant(c.admin, supCtx, async db => {
    const id = randomUUID();
    await db.$client.query("INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,actor_membership_id) VALUES($1,$2,'ApproveExtraStep',$3,$4,'processing',$5)", [w.p.tenantId, id, `forged:${id}`, "a".repeat(64), sup2().membershipId]);
    await db.$client.query("SET LOCAL ROLE jobguard_runtime");
    await db.$client.query("SELECT app.xa_approve($1,$2,$3,$4,0,$5,$6,false,NULL)", [s.jobId, s.requestId, id, sup().membershipId, s.hash, s.net]);
  })).rejects.toMatchObject({ message: "INVALID_COMMAND" });
  for (const fn of ["xa_begin", "xa_open_request", "xa_event", "xa_open_decision", "xa_resolve_decision", "xa_requirement", "xa_fact_guard"])
    expect((await sql("SELECT has_function_privilege('jobguard_runtime',p.oid,'EXECUTE') x FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname=$1", [fn]))[0].x).toBe(false);
  for (const fn of ["xa_submit", "xa_price", "xa_approve", "xa_withdraw", "xa_mark_duplicate", "xa_issue_link", "xa_revoke_link", "xa_client_decide", "xa_escalate"])
    expect((await sql("SELECT p.prosecdef,r.rolname FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.pronamespace='app'::regnamespace AND p.proname=$1", [fn]))[0]).toEqual({ prosecdef: true, rolname: "jobguard_migration" });
  expect((await sql("SELECT pg_get_functiondef(p.oid) d FROM pg_proc p WHERE p.proname='xa_queue'"))[0].d).not.toMatch(/finding|suppress|advisory/iu); // nothing advisory can hide a mandatory item
  for (const t of ["extra_approval_request", "extra_approval_step_fact", "extra_approval_outcome"]) await expect(c.admin.query(`UPDATE app.${t} SET tenant_id=tenant_id`)).rejects.toMatchObject({ code: "55000" });
});

it("E5B-10 a later rule version leaves an existing snapshot unchanged (runs last: it changes the contract's rules)", async () => {
  const s = await submitted(c, w, 40000);
  const before = (await sql("SELECT rule_version_id,rule_document_hash,requirement::text r,comparisons::text x FROM app.extra_approval_request WHERE id=$1", [s.requestId]))[0];
  await reviseRules(c, w, { ...demoRules, proceedLimit: { pence: 99, currency: "GBP" }, bands: [{ upToPence: null, steps: [{ role: "surveyor", timeLimitMinutes: 5, escalationRole: "surveyor", alternateRoles: [] }] }] });
  expect((await sql("SELECT rule_version_id,rule_document_hash,requirement::text r,comparisons::text x FROM app.extra_approval_request WHERE id=$1", [s.requestId]))[0]).toEqual(before);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(s, 0)))).toBe("ok"); // still judged by its own snapshot (supervisor), not the new surveyor-only rule
  const fresh = await submitted(c, w, 40000);
  expect((await sql("SELECT requirement->'steps'->0->>'role' role FROM app.extra_approval_request WHERE id=$1", [fresh.requestId]))[0].role).toBe("surveyor");
});

it("E5B-11 escalation fires once, only listed alternates gain authority, original approvers keep it", async () => {
  const wait = 61_000 - (Date.now() - tSlow); if (wait > 0) await sleep(wait + 500);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, surveyor()), surveyor(), approveInput(slow, 0)))).toBe("PERMISSION_DENIED"); // before any escalation
  const first = (await repo.escalateOverdue(verifiedTenantContextForQueuedJob(ctx.tenantId))).filter(x => x.request_id === slow.requestId);
  expect(first).toHaveLength(1); expect(first[0]!.eligible_roles).toEqual(["commercial_manager", "surveyor"]);
  const restarted = new ExtraApprovalRepository(c.runtime); // a restarted worker
  expect((await restarted.escalateOverdue(verifiedTenantContextForQueuedJob(ctx.tenantId))).filter(x => x.request_id === slow.requestId)).toEqual([]);
  expect(await sql("SELECT 1 FROM app.extra_escalation_fact WHERE request_id=$1", [slow.requestId])).toHaveLength(1);
  const q = (await repo.queue(await testActorContext(c.admin, ctx, surveyor()), surveyor().membershipId)).filter(x => x.request_id === slow.requestId);
  expect(q).toHaveLength(1); expect(q[0]).toMatchObject({ lane: "mandatory", escalated: true, overdue: true });
  expect((await repo.queue(await testActorContext(c.admin, ctx, sup()), sup().membershipId)).filter(x => x.request_id === slow.requestId)).toHaveLength(1); // original approver still eligible
  expect((await repo.queue(await testActorContext(c.admin, ctx, w.members.finance.member), w.members.finance.member.membershipId)).filter(x => x.request_id === slow.requestId)).toEqual([]);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, w.members.finance.member), w.members.finance.member, approveInput(slow, 0)))).toBe("PERMISSION_DENIED");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, surveyor()), surveyor(), approveInput(slow, 0)))).toBe("ok"); // an agreed backup, after the wait
  expect(await chain(c, w)).toBeTruthy();
}, 180_000);

it("E5B-11 an unpriced submitted extra can be priced once, by a surveyor, and then approved", async () => {
  await reviseRules(c, w, demoRules); // an earlier test leaves a single surveyor step in force; this one needs the demo bands
  const u = await submitted(c, w, null);
  const price = async (by: ReturnType<typeof surveyor>, net: number, commandId = randomUUID()) => fixturePrice(c, repo, await testActorContext(c.admin, ctx, by), by, { commandId, jobId: u.jobId, extraId: u.extraId, netPence: net });
  expect(await code(price(sup(), 60000))).toBe("PERMISSION_DENIED"); // only surveyors price
  expect(await code(price(surveyor(), 0))).toBe("INVALID_COMMAND");
  expect(await code(price(surveyor(), 600.5))).toBe("INVALID_COMMAND"); // whole pence only
  expect(await sql("SELECT 1 FROM app.extra_approval_request WHERE variation_id=$1 AND request_revision=2", [u.extraId])).toEqual([]);
  const cmd = randomUUID(), priced = await price(surveyor(), 60000, cmd);
  expect(priced).toMatchObject({ state: "awaiting_approval", requestRevision: 2, netPence: 60000, stepCount: 2, supersededRequestId: u.requestId });
  expect(await price(surveyor(), 60000, cmd)).toEqual(priced); // replay returns the first answer
  expect(await code(price(surveyor(), 70000))).toBe("INVALID_TRANSITION"); // already priced: a price change after that is a revision
  const req = (await sql("SELECT net_pence::int net,binding_id,requirement->'steps' steps FROM app.extra_approval_request WHERE id=$1", [priced.requestId]))[0];
  expect(req.net).toBe(60000); expect(req.binding_id).not.toBeNull(); expect(req.steps).toHaveLength(2); // the priced requirement replaces the unpriced one (which assumed every step)
  expect(await sql("SELECT 1 FROM app.extra_approval_outcome WHERE request_id=$1", [u.requestId])).toEqual([]); // superseded, not decided
  expect(await sql("SELECT d.id FROM app.decision d LEFT JOIN app.decision_resolution r ON(r.tenant_id,r.decision_id)=(d.tenant_id,d.id) WHERE d.subject_ref LIKE $1 AND r.id IS NULL", [`${u.requestId}:%`])).toEqual([]);
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), { ...approveInput({ ...u, net: 60000 }, 0) }))).toBe("STALE_REVISION"); // the unpriced snapshot is no longer approvable
  const p = { ...u, requestId: priced.requestId as string, hash: priced.revisionHash as string, net: 60000 };
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(p, 0, { revisionHash: u.hash })))).toBe("HASH_MISMATCH");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(p, 0, { netPence: 60001 })))).toBe("HASH_MISMATCH");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup()), sup(), approveInput(p, 0)))).toBe("ok");
  expect(await code(repo.approveExtraStep(await testActorContext(c.admin, ctx, sup2()), sup2(), approveInput(p, 1)))).toBe("ok");
  expect((await outcome(p.requestId))[0]).toMatchObject({ kind: "approved" });
  expect(await lastEvent(u.extraId)).toBe("approved");
  expect(await code(price(surveyor(), 80000))).toBe("INVALID_TRANSITION"); // decided: only ReviseExtra
  expect(await chain(c, w)).toBeTruthy();
}, 120_000);

it("MON-8 a queued approval message is cancelled after agreement loss without an adapter call", async () => {
  const other=await chainWorld(c), context=await other.ctx, repository=new ExtraApprovalRepository(c.runtime);
  const s=await submitted(c,other,150000);
  await repository.approveExtraStep(await testActorContext(c.admin, context, other.members.supervisor.member),other.members.supervisor.member,approveInput(s,0));
  await repository.approveExtraStep(await testActorContext(c.admin, context, other.supervisor2.member),other.supervisor2.member,approveInput(s,1));
  const token=newToken(),recipient=await emailOf(c,other,other.members.client_approver.member.membershipId);
  const sent=await repository.issueClientApproval(await testActorContext(c.admin, context, other.members.surveyor.member),other.members.surveyor.member,{version:"issue-client-approval.v1",commandId:randomUUID(),jobId:s.jobId,requestId:s.requestId,
    approverMembershipId:other.members.client_approver.member.membershipId,recipient,linkToken:token,expiresAt:new Date(Date.now()+3600_000)});
  await c.admin.query(`INSERT INTO app.contractor_agreement_status_revision
    SELECT tenant_id,$2,assignment_id,revision+1,'suspended',schema_version,environment,clock_timestamp(),$3
    FROM app.contractor_agreement_status_revision WHERE tenant_id=$1 ORDER BY revision DESC LIMIT 1`,[other.p.tenantId,randomUUID(),`fictional-fixture:${randomUUID()}`]);
  const deliver=vi.fn(async()=>({kind:"succeeded" as const,providerReference:"fictional"}));
  const adapter={name:"fake_email" as const,supportsProviderDeduplication:true,deliver,reconcile:async()=>"unknown" as const};
  const executor=new ActionExecutor(c.runtime,new Map([["fake_email",adapter]]),{emit:vi.fn()});
  await executor.execute(context,sent.outboxActionId as string);await executor.execute(context,sent.outboxActionId as string);
  expect(deliver).not.toHaveBeenCalled();
  expect((await sql("SELECT status FROM app.action_outbox WHERE id=$1",[sent.outboxActionId]))[0].status).toBe("cancelled");
  expect(await sql("SELECT 1 FROM app.action_attempt WHERE action_id=$1",[sent.outboxActionId])).toEqual([]);
  // Security revocation remains available even while new approval work is refused.
  await repository.revokeClientApproval(await testActorContext(c.admin, context, other.members.owner.member),other.members.owner.member,{version:"revoke-client-approval.v1",commandId:randomUUID(),jobId:s.jobId,linkId:sent.linkId});
});

// LATER-SAFETY-36: fresh worlds keep grant revocation isolated from earlier journeys.
async function queuedSurveyorSend() {
  const world = await chainWorld(c), context = await world.ctx;
  const approval = new ExtraApprovalRepository(c.runtime), s = await submitted(c, world, 150000);
  await approval.approveExtraStep(await testActorContext(c.admin, context, world.members.supervisor.member), world.members.supervisor.member, approveInput(s, 0));
  await approval.approveExtraStep(await testActorContext(c.admin, context, world.supervisor2.member), world.supervisor2.member, approveInput(s, 1));
  const sender = world.members.surveyor;
  const sent = await approval.issueClientApproval(await testActorContext(c.admin, context, sender.member), sender.member, {
    version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
    approverMembershipId: world.members.client_approver.member.membershipId,
    recipient: await emailOf(c, world, world.members.client_approver.member.membershipId),
    linkToken: newToken(), signinDigest: sha256Hex(randomUUID()), expiresAt: new Date(Date.now() + 3600_000),
  });
  const deliver = vi.fn<import("../src/outbox.js").OutboundAdapter["deliver"]>(async () => ({ kind: "succeeded" as const, providerReference: `synthetic:${randomUUID()}` }));
  const executor = new ActionExecutor(c.runtime, new Map([["fake_email", {
    name: "fake_email" as const, supportsProviderDeduplication: true, deliver, reconcile: async () => "unknown" as const,
  }]]), { emit: () => undefined });
  const execute = (scope = context) => executor.execute(scope, sent.outboxActionId);
  const state = async () => (await sql("SELECT status FROM app.action_outbox WHERE tenant_id=$1 AND id=$2", [world.p.tenantId, sent.outboxActionId]))[0].status;
  const attempts = () => sql("SELECT id FROM app.action_attempt WHERE tenant_id=$1 AND action_id=$2", [world.p.tenantId, sent.outboxActionId]);
  const audit = () => sql("SELECT actor_ref,subject_ref,payload FROM app.audit_event WHERE tenant_id=$1 AND payload->'references'->>'outboxId'=$2 AND event_type='contractor.extra.client_authority_lost' ORDER BY sequence", [world.p.tenantId, sent.outboxActionId]);
  return { world, context, sender, sent, jobId: s.jobId, deliver, execute, state, attempts, audit };
}

it.each(["pending", "retryable"])("LATER-SAFETY-36 cancels a %s send after its surveyor grant is revoked; restoring the role cannot revive it", async status => {
  const q = await queuedSurveyorSend();
  if (status === "retryable") {
    q.deliver.mockResolvedValueOnce({ kind: "retryable", code: "synthetic_unavailable" });
    await q.execute();
    expect(await q.state()).toBe("retryable");
  }
  const calls = q.deliver.mock.calls.length, attempts = (await q.attempts()).length;
  await command(c, q.world, { kind: "grant.revoke", grantId: q.sender.grant });
  if (status === "retryable") {
    // Not yet due: the executor does not claim it, so nothing is delivered.
    await expect(q.execute()).resolves.toBeUndefined();
    expect(await q.state()).toBe("retryable");
    expect(q.deliver).toHaveBeenCalledTimes(calls);
    await sql("UPDATE app.action_outbox SET next_attempt_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [q.world.p.tenantId, q.sent.outboxActionId]);
  }
  await expect(q.execute()).resolves.toBeUndefined();
  expect(await q.state()).toBe("cancelled");
  expect(q.deliver).toHaveBeenCalledTimes(calls);
  expect(await q.attempts()).toHaveLength(attempts);
  expect(await q.audit()).toEqual([{
    actor_ref: "system:outbox", subject_ref: q.jobId,
    // The same checked cancellation now runs with the worker's authenticated login.
    payload: { references: { auditTrust: "checked_operation", auditActorKind: "system",
      auditActorRef: "system:database:lp10_fixture_worker", linkId: q.sent.linkId, outboxId: q.sent.outboxActionId }, hashes: {} },
  }]);
  await command(c, q.world, { kind: "grant.create", membershipId: q.sender.member.membershipId,
    role: "surveyor", scope: { kind: "branch", id: q.world.demo.branchId }, contractId: null });
  // LP-6d: the sender's authority is read inside the sender's own bound request.
  const restored = await withTenant(c.runtime, await testActorContext(c.admin, q.context, q.sender.member), db => db.$client.query(
    "SELECT app.xc_send_authority($1,k.variation_id) allowed FROM app.extra_client_link k WHERE k.tenant_id=$2 AND k.outbox_action_id=$3",
    [q.sender.member.membershipId, q.world.p.tenantId, q.sent.outboxActionId]));
  expect(restored.rows).toEqual([{ allowed: true }]);
  await q.execute();
  expect(await q.state()).toBe("cancelled");
  expect(q.deliver).toHaveBeenCalledTimes(calls);
  expect(await q.attempts()).toHaveLength(attempts);
  expect(await q.audit()).toHaveLength(1);
  expect(await chain(c, q.world)).toBeTruthy();
});

it("LATER-SAFETY-36 keeps a surveyor's send executable when another sender loses a grant", async () => {
  const q = await queuedSurveyorSend();
  await command(c, q.world, { kind: "grant.revoke", grantId: q.world.otherSurveyor.grant });
  await q.execute();
  expect(q.deliver).toHaveBeenCalledOnce();
  expect(await q.state()).toBe("succeeded");
  expect(await q.attempts()).toHaveLength(1);
  expect(await q.audit()).toEqual([]);
});

it("LATER-SAFETY-36 still cancels a client send after sender membership revocation", async () => {
  const q = await queuedSurveyorSend();
  await command(c, q.world, { kind: "membership.revoke", membershipId: q.sender.member.membershipId });
  await expect(q.execute()).resolves.toBeUndefined();
  expect(await q.state()).toBe("cancelled");
  expect(q.deliver).not.toHaveBeenCalled();
  expect(await q.attempts()).toEqual([]);
  expect(await q.audit()).toHaveLength(1);
});

it("LATER-SAFETY-36 ignores another tenant's role revocation and cannot cancel a foreign action", async () => {
  const q = await queuedSurveyorSend(), other = await queuedSurveyorSend();
  await command(c, other.world, { kind: "grant.revoke", grantId: other.sender.grant });
  await other.execute(q.context);
  expect(await other.state()).toBe("pending");
  expect(await other.audit()).toEqual([]);
  await q.execute();
  expect(await q.state()).toBe("succeeded");
  expect(q.deliver).toHaveBeenCalledOnce();
  expect(await q.audit()).toEqual([]);
  await expect(other.execute()).resolves.toBeUndefined();
  expect(other.deliver).not.toHaveBeenCalled();
});
