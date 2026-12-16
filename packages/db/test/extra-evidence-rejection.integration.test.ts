// EP-CC-S2b: the evidence in front of the approver, and reasons on rejections (docs/contracts/extra-entitlement-v1.md) on real PostgreSQL 16. Made-up data only.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { rejectionNoteV1 } from "@jobguard/core";
import { ExtraApprovalRepository, ExtraCommercialReadRepository, verifiedTenantContextFromMembership, type AuthenticatedMembership } from "../src/index.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { approveInput, chainWorld, cluster, emailOf, newJob, newToken, raiseOn, submitted, type ChainWorld, type Cluster } from "./extra-approval-chain-fixtures.js";
import { invalidate, photo } from "./site-extra-evidence-fixtures.js";
import { decideV1, latestDecisionOf, orderRevisionOf } from "./extra-price-v2-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";

let c: Cluster, w: ChainWorld, repo: ExtraApprovalRepository, identity: Pool;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code ?? e.message ?? String(e));
const refusal = (p: Promise<unknown>) => p.then(() => "ok", (e: { message?: string }) => e.message ?? String(e));
const as = async (m: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, m);
const surveyor = () => w.members.surveyor.member, sup = () => w.members.supervisor.member, sup2 = () => w.supervisor2.member, client = () => w.members.client_approver.member;
const q = async (sql: string, args: unknown[] = []) => (await c.admin.query(sql, args)).rows;
const evidence = async (s: { jobId: string; extraId: string }, by = sup()) =>
  repo.requestEvidence(await as(by), by, { version: "extra-request-evidence-query.v1", jobId: s.jobId, extraId: s.extraId }) as Promise<{
    requests: { requestId: string; evidence: { status: string; items?: { ordinal: number; role: string; evidenceId: string; sha256: string; invalidated: { reasonCode: string; invalidatedAt: string } | null }[] }; rejection?: { reasonCode: string; note: string | null } }[] }>;
const rejectV2 = async (s: { jobId: string; extraId: string; requestId: string; hash: string; net: number }, step: number, reasonCode: string, note?: string, commandId = randomUUID()) =>
  repo.rejectExtra(await as(sup()), sup(), { ...approveInput(s, step), commandId, version: "reject-extra.v2", extraId: s.extraId, reasonCode, ...(note === undefined ? {} : { note }) });
/** A submitted extra whose binding has its `additional` decision where the fixture price did not already record one. */
async function ready(net: number) {
  const s = await submitted(c, w, net);
  const binding = (await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [s.requestId]))[0].binding_id as string;
  const decided = (await q("SELECT 1 FROM app.extra_entitlement_decision WHERE binding_id=$1", [binding])).length > 0;
  if (!decided && (await q("SELECT app.xa_entitlement_blocked($1,$2,$3,$4) b", [w.p.tenantId, s.jobId, s.extraId, binding]))[0].b)
    await repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1({ jobId: s.jobId, extraId: s.extraId, bindingId: binding,
      workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: await latestDecisionOf(c, s.extraId) }, "additional", "not_on_order"));
  return { ...s, bindingId: binding };
}

beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  c = await cluster(); w = await chainWorld(c); repo = new ExtraApprovalRepository(c.runtime);
  await c.admin.query("ALTER ROLE jobguard_identity LOGIN PASSWORD 'synthetic'");
  identity = new Pool({ ...c.config, database: c.admin.options.database, user: "jobguard_identity", max: 2 });
}, 300_000);
afterAll(async () => { await identity?.end(); await c?.close(); vi.unstubAllEnvs(); });

/** Decide the binding additional if its flags hold approval. */
async function clear(s: { jobId: string; extraId: string }, bindingId: string) {
  if ((await q("SELECT app.xa_entitlement_blocked($1,$2,$3,$4) b", [w.p.tenantId, s.jobId, s.extraId, bindingId]))[0].b)
    await repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1({ jobId: s.jobId, extraId: s.extraId, bindingId,
      workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: await latestDecisionOf(c, s.extraId) }, "additional", "not_on_order"));
}
/** A free-text extra quoted against a verified photo of its own job (basis evidence), and submitted. Optionally the photo is invalidated before submission. */
async function withEvidence(net: number, options: { invalidateFirst?: boolean } = {}) {
  const jobId = await newJob(c, w), extraId = await raiseOn(c, w, jobId), ctx = await w.ctx;
  const uploaded = await photo(c, { ctx, jobId });
  const e = (await q("SELECT id,sha256 FROM app.evidence_object WHERE upload_id=$1", [uploaded.id]))[0] as { id: string; sha256: string };
  const priced = await repo.priceExtra(await as(surveyor()), surveyor(), { version: "price-extra.v2", commandId: randomUUID(), jobId, extraId,
    basis: { kind: "surveyor_quoted", netPence: net, method: "quotation", note: "Fictional supplier quotation", evidenceId: e.id } });
  if (options.invalidateFirst) await invalidate(c, w, e.id);
  await clear({ jobId, extraId }, String(priced.bindingId));
  const r = await repo.submitExtra(await as(sup()), sup(), { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId });
  return { jobId, extraId, requestId: String(r.requestId), hash: String(r.revisionHash), net, evidence: e };
}

describe("the request's evidence list", () => {
  it("records the evidence current when the request opened, keyed by the request, and never changes", async () => {
    const s = await withEvidence(40000);
    const first = (await evidence(s)).requests;
    expect(first).toEqual([{ requestId: s.requestId, requestRevision: 1, evidence: { status: "recorded", items: [{ ordinal: 1, role: "basis_evidence", evidenceId: s.evidence.id, sha256: s.evidence.sha256, invalidated: null }] } }]);
    // The request hash is unchanged by the list.
    expect((await q("SELECT revision_hash FROM app.extra_approval_request WHERE id=$1", [s.requestId]))[0].revision_hash).toBe(s.hash);
    // Immutable, even for the database owner's session.
    for (const sql of ["UPDATE app.extra_request_evidence SET sha256=repeat('0',64) WHERE request_id=$1", "DELETE FROM app.extra_request_evidence WHERE request_id=$1",
      "UPDATE app.extra_request_evidence_list SET item_count=0 WHERE request_id=$1", "DELETE FROM app.extra_request_evidence_list WHERE request_id=$1"])
      expect(await code(c.admin.query(sql, [s.requestId]))).not.toBe("ok");
    // The application login can read the list but never write one.
    expect(await code(c.runtime.query("INSERT INTO app.extra_request_evidence_list(tenant_id,request_id,job_id,variation_id,item_count) VALUES($1,$2,$3,$4,0)",
      [w.p.tenantId, randomUUID(), s.jobId, s.extraId]))).not.toBe("ok");

    // A rejection and a revision with no evidence open a second request with its own (empty) list; the first list is as it was.
    await rejectV2(s, 0, "insufficient_evidence", "Need a photo of the finished work.");
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId,
      basis: { kind: "surveyor_quoted", netPence: 35000, method: "quotation", note: "Fictional revised quotation" }, reason: "response_to_rejection", answersRequestId: s.requestId });
    const both = (await evidence(s)).requests;
    expect(both[0]).toEqual({ ...first[0], rejection: { reasonCode: "insufficient_evidence", note: "Need a photo of the finished work." } });
    expect(both[1]).toEqual({ requestId: String(revised.requestId), requestRevision: 2, evidence: { status: "recorded", items: [] } });
  });

  it("marks an item invalidated after the request recorded it, with the reason and time, on the approver's list and the entitlement context", async () => {
    const s = await withEvidence(40000);
    await invalidate(c, w, s.evidence.id);
    const row = (await q("SELECT reason_code,to_char(invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') at FROM app.evidence_invalidation WHERE evidence_id=$1", [s.evidence.id]))[0]!;
    const invalidated = { reasonCode: row.reason_code, invalidatedAt: row.at };
    // The recorded item stays (id and hash as recorded); it now says it is no longer current.
    expect((await evidence(s)).requests[0]!.evidence).toEqual({ status: "recorded",
      items: [{ ordinal: 1, role: "basis_evidence", evidenceId: s.evidence.id, sha256: s.evidence.sha256, invalidated }] });
    const member = surveyor(), id = randomUUID();
    await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
      SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [id, member.tenantId, member.membershipId, member.identityUserId, digestOf(id)]);
    const ctx = await new ExtraCommercialReadRepository(c.runtime).entitlementContext(verifiedTenantContextFromMembership(member, { kind: "contractor_practice", credential: id }), id, s.jobId, s.extraId);
    expect(ctx.requestEvidence).toMatchObject({ status: "recorded", items: [{ evidenceId: s.evidence.id, invalidated }] });
  });

  it("leaves out invalidated evidence, reads `not_recorded` for a request with no stored list, and is refused to another company's member", async () => {
    const s = await withEvidence(40000, { invalidateFirst: true });
    expect((await evidence(s)).requests[0]!.evidence).toEqual({ status: "recorded", items: [] });
    expect(await code(evidence(s, w.otherSupervisor.member))).toBe("PERMISSION_DENIED");
    // A request opened before 0788 has no list (simulated by removing this one's rows with triggers off for one transaction).
    const t = await ready(40000), legacy = await c.admin.connect();
    try {
      await legacy.query("BEGIN");
      await legacy.query("SET LOCAL session_replication_role=replica");
      await legacy.query("DELETE FROM app.extra_request_evidence WHERE request_id=$1", [t.requestId]);
      await legacy.query("DELETE FROM app.extra_request_evidence_list WHERE request_id=$1", [t.requestId]);
      await legacy.query("COMMIT");
    } finally { legacy.release(); }
    expect((await evidence(t)).requests[0]!.evidence).toEqual({ status: "not_recorded" });
  });
});

describe("rejection reasons and notes", () => {
  it("a £500 request rejected as price_too_high is revised to £300 as response_to_rejection and approved, with both figures and both reasons", async () => {
    const s = await ready(50000);
    const rejected = await rejectV2(s, 0, "price_too_high", "Rate list gives less for this.");
    expect(rejected).toMatchObject({ requestId: s.requestId, state: "rejected" });
    expect(await q("SELECT kind,reason_code FROM app.extra_approval_outcome WHERE request_id=$1", [s.requestId])).toEqual([{ kind: "rejected", reason_code: "price_too_high" }]);
    expect(await q("SELECT reason_code,note FROM app.extra_rejection_note WHERE request_id=$1", [s.requestId])).toEqual([{ reason_code: "price_too_high", note: "Rate list gives less for this." }]);
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId,
      basis: { kind: "surveyor_quoted", netPence: 30000, method: "agreed_lump_sum", note: "Agreed on the phone (fictional)" }, reason: "response_to_rejection", answersRequestId: s.requestId });
    const next = { ...s, requestId: String(revised.requestId), hash: String(revised.revisionHash), net: Number(revised.netPence), bindingId: String(revised.bindingId) };
    if ((await q("SELECT app.xa_entitlement_blocked($1,$2,$3,$4) b", [w.p.tenantId, s.jobId, s.extraId, next.bindingId]))[0].b)
      await repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1({ jobId: s.jobId, extraId: s.extraId, bindingId: next.bindingId,
        workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: await latestDecisionOf(c, s.extraId) }, "additional", "not_on_order"));
    expect(await repo.approveExtraStep(await as(sup()), sup(), approveInput(next, 0))).toMatchObject({ state: "approved" });
    expect(await q(`SELECT q.net_pence::int net,o.kind,o.reason_code,p.revision_reason,p.answers_request_id FROM app.extra_approval_request q
      JOIN app.extra_approval_outcome o ON o.request_id=q.id LEFT JOIN app.extra_pricing_basis p ON p.binding_id=q.binding_id WHERE q.variation_id=$1 ORDER BY q.request_revision`, [s.extraId]))
      .toEqual([{ net: 50000, kind: "rejected", reason_code: "price_too_high", revision_reason: null, answers_request_id: null },
        { net: 30000, kind: "approved", reason_code: null, revision_reason: "response_to_rejection", answers_request_id: s.requestId }]);
  });

  it("v2 takes only the seven reasons and a 1..500 character note, replays exactly, refuses a changed note, and v1 is unchanged", async () => {
    const s = await ready(40000);
    expect(await code(rejectV2(s, 0, "price_not_agreed"))).toBe("INVALID_COMMAND");
    const other = await ready(40000);
    expect(await code(rejectV2({ ...s, extraId: other.extraId }, 0, "quantity_disputed"))).toBe("NOT_FOUND");
    expect(await code(rejectV2(s, 0, "quantity_disputed", ""))).toBe("INVALID_COMMAND");
    expect(await code(rejectV2(s, 0, "quantity_disputed", "x".repeat(501)))).toBe("INVALID_COMMAND");
    expect(await code(rejectV2(s, 0, "quantity_disputed", "   "))).toBe("INVALID_COMMAND");
    // Pre-review P2 4: one rule in the API and the database. Whitespace-only (tabs and line breaks too), control characters and bidi marks are refused.
    for (const bad of ["\t\n \r", "Ten metres\u0007", "Price \u202Eesimorp", "a\u2066b"]) expect(await code(rejectV2(s, 0, "quantity_disputed", bad)), JSON.stringify(bad)).toBe("INVALID_COMMAND");
    const valid = async (note: string) => (await q("SELECT app.xa_rejection_note_valid($1) v", [note]))[0].v as boolean;
    for (const bad of ["", "   ", "\t\n \r\f\v", "x".repeat(501), "Ten metres\u0007", "a\u007Fb", "a\u0085b", "Price \u202Eesimorp", "a\u2066b", "a\u200Fb"]) expect(await valid(bad), JSON.stringify(bad)).toBe(false);
    for (const good of ["Measured 6 m.\nNot 10 m.", "\tIndented", "x".repeat(500), "Prix \u00e0 revoir"]) expect(await valid(good), JSON.stringify(good)).toBe(true);
    // 0804: the database rule is the core rule (rejectionNoteV1): Unicode blanks, zero-width-only notes and U+061C are refused too.
    for (const bad of ["\u00A0\u3000", "\u200B\u200D", "\uFEFF \u2028", "\u1680\u205F\u2060", "a\u061Cb", "\u2000\u200A\u202F\u2029"]) expect(await valid(bad), JSON.stringify(bad)).toBe(false);
    for (const good of ["Prix\u00A0\u00e0 revoir", "\u3000Indented", "\u{1F600}".repeat(500), "a\u200Bb"]) expect(await valid(good), JSON.stringify(good)).toBe(true);
    const parity = ["", " ", "\u00A0", "\u200C", "ok", "\u0085", "a\u202Ab", "\u{1F600}".repeat(501), "x".repeat(500), "\u3000\u3000x", "\uFEFFnote", "a\u2067b", "\r\n"];
    for (const note of parity) expect(await valid(note), JSON.stringify(note)).toBe(rejectionNoteV1.safeParse(note).success);
    expect(await code(c.admin.query("INSERT INTO app.extra_rejection_note(tenant_id,request_id,command_id,reason_code,note) VALUES($1,$2,$3,'not_agreed',$4)",
      [w.p.tenantId, s.requestId, randomUUID(), "\t \n"]))).not.toBe("ok");
    // The database refuses the same thing on its own.
    expect(await code(c.admin.query("SELECT app.xa_record_rejection_note($1,$2,$3,'price_not_agreed',NULL)", [w.p.tenantId, s.requestId, randomUUID()]))).not.toBe("ok");
    const id = randomUUID(), first = await rejectV2(s, 0, "quantity_disputed", "Measured 6 m, not 10 m.", id);
    expect(await rejectV2(s, 0, "quantity_disputed", "Measured 6 m, not 10 m.", id)).toEqual(first);
    expect(await code(rejectV2(s, 0, "quantity_disputed", "Measured 7 m.", id))).not.toBe("ok");
    expect(await q("SELECT count(*)::int n FROM app.extra_rejection_note WHERE request_id=$1", [s.requestId])).toEqual([{ n: 1 }]);
    expect(await code(c.admin.query("UPDATE app.extra_rejection_note SET note='changed' WHERE request_id=$1", [s.requestId]))).not.toBe("ok");
    expect(await code(c.runtime.query("INSERT INTO app.extra_rejection_note(tenant_id,request_id,command_id,reason_code,note) VALUES($1,$2,$3,'not_agreed','x')",
      [w.p.tenantId, s.requestId, id]))).not.toBe("ok");
    // A rejection without a note keeps only the reason; v1 still takes its own slug and writes no note.
    const t = await ready(40000);
    await rejectV2(t, 0, "already_on_order");
    expect((await evidence(t)).requests[0]!.rejection).toEqual({ reasonCode: "already_on_order", note: null });
    const u = await ready(40000);
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(u, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    expect((await evidence(u)).requests[0]!.rejection).toEqual({ reasonCode: "price_not_agreed", note: null });
  });

  it("0804 parity sweep: for every BMP character the database note rule and rejectionNoteV1 agree, alone and inside a note (#1305 LATER)", async () => {
    // U+0000 cannot be stored in text and lone surrogates are not valid UTF-8, so both are left out.
    const chars: string[] = [];
    for (let cp = 1; cp <= 0xffff; cp++) if (cp < 0xd800 || cp > 0xdfff) chars.push(String.fromCharCode(cp));
    for (const cp of [0x1f600, 0xe0001, 0xe0020, 0x1d173, 0x10ffff]) chars.push(String.fromCodePoint(cp));
    const notes = chars.flatMap(ch => [ch, `a${ch}b`, `${ch}${ch}`]);
    const rows = await q("SELECT ord::int i, app.xa_rejection_note_valid(n) v FROM unnest($1::text[]) WITH ORDINALITY u(n, ord) ORDER BY ord", [notes]);
    expect(rows).toHaveLength(notes.length);
    const mismatches = rows.filter(r => r.v !== rejectionNoteV1.safeParse(notes[r.i - 1]).success)
      .map(r => notes[r.i - 1]!).slice(0, 10).map(n => [...n].map(ch => ch.codePointAt(0)!.toString(16)).join(" "));
    expect(mismatches).toEqual([]);
  });

  it("the client link takes a reason and note on rejection, never on approval, and never an amount", async () => {
    const s = await ready(150000);
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)); await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
    const token = newToken(), email = await emailOf(c, w, client().membershipId);
    await repo.issueClientApproval(await as(surveyor()), surveyor(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
      approverMembershipId: client().membershipId, recipient: email, linkToken: token, expiresAt: new Date(Date.now() + 3600_000) });
    const decideAs = async (over: Record<string, unknown>) => repo.decideClientApproval(await as(client()), client(), { version: "decide-client-approval.v2", commandId: randomUUID(),
      jobId: s.jobId, requestId: s.requestId, linkToken: token, email, revisionHash: s.hash, netPence: s.net, decision: "reject", fictionalRoleName: "Fictional Housing Approver",
      actualTesterReference: "tester:practice", ...over });
    expect(await code(decideAs({ decision: "approve", reasonCode: "not_agreed" }))).toBe("INVALID_COMMAND");
    expect(await code(decideAs({ decision: "approve", note: "fine" }))).toBe("INVALID_COMMAND");
    expect(await code(decideAs({ reasonCode: "too_dear" }))).toBe("INVALID_COMMAND");
    // Pre-review P2 5: a v2 rejection names its reason (refused before the database).
    expect(await code(decideAs({}))).toBe("INVALID_COMMAND");
    expect(await code(decideAs({ note: "No reason given" }))).toBe("INVALID_COMMAND");
    expect(await code(decideAs({ reasonCode: "not_authorised_work", amountPence: 100 }))).toBe("INVALID_COMMAND");
    expect(await decideAs({ reasonCode: "not_authorised_work", note: "We did not ask for this work." })).toMatchObject({ state: "rejected" });
    expect(await q("SELECT o.actor_kind,o.reason_code,n.note FROM app.extra_approval_outcome o JOIN app.extra_rejection_note n ON n.request_id=o.request_id WHERE o.request_id=$1", [s.requestId]))
      .toEqual([{ actor_kind: "client_approver", reason_code: "not_authorised_work", note: "We did not ask for this work." }]);
  });

  it("the customer session's decide takes an optional reason and note; without them it is exactly as before", async () => {
    const link = async (s: { jobId: string; requestId: string }) => {
      const actor = client().membershipId, recipient = await emailOf(c, w, actor);
      const signin = randomUUID().replaceAll("-", "").repeat(2), session = randomUUID().replaceAll("-", "").repeat(2);
      await repo.issueClientApproval(await as(surveyor()), surveyor(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
        approverMembershipId: actor, recipient, linkToken: newToken(), signinDigest: signin, expiresAt: new Date(Date.now() + 3600_000) });
      await identity.query("SELECT identity.extra_customer_use($1,$2,$3,$4,$5,'redeem')", [w.p.tenantId, s.jobId, actor, signin, session]);
      return (input: Record<string, unknown>) => identity.query("SELECT identity.extra_customer_approval($1,$2,$3,$4,$5::jsonb) r",
        [w.p.tenantId, s.jobId, actor, session, { version: "extra-customer.v1", jobId: s.jobId, requestId: s.requestId, ...input }]).then(r => r.rows[0].r);
    };
    const atClient = async () => {
      const s = await ready(150000);
      await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)); await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
      return s;
    };
    const s = await atClient(), call = await link(s), base = { action: "decide", revisionHash: s.hash, netPence: s.net };
    for (const bad of [{ decision: "approve", reasonCode: "not_agreed" }, { decision: "approve", note: null }, { decision: "reject", reasonCode: "too_dear" },
      { decision: "reject", reasonCode: 7 }, { decision: "reject", note: "" }, { decision: "reject", note: "x".repeat(501) }, { decision: "reject", note: 5 }, { decision: "reject", amountPence: 1 }])
      expect(await refusal(call({ ...base, commandId: randomUUID(), ...bad }))).toBe("CUSTOMER_REFUSED");
    expect(await refusal(call({ action: "view", reasonCode: "not_agreed" }))).toBe("CUSTOMER_REFUSED");
    const id = randomUUID();
    await call({ ...base, commandId: id, decision: "reject", reasonCode: "quantity_disputed", note: "Two doors, not three." });
    expect(await q("SELECT o.reason_code,n.note FROM app.extra_approval_outcome o LEFT JOIN app.extra_rejection_note n ON n.request_id=o.request_id WHERE o.request_id=$1", [s.requestId]))
      .toEqual([{ reason_code: "quantity_disputed", note: "Two doors, not three." }]);
    // A legacy decide input (no reason or note) still records not_agreed and no note.
    const t = await atClient(), legacy = await link(t);
    await legacy({ ...base, revisionHash: t.hash, netPence: t.net, commandId: randomUUID(), decision: "reject" });
    expect(await q("SELECT o.reason_code,n.note FROM app.extra_approval_outcome o LEFT JOIN app.extra_rejection_note n ON n.request_id=o.request_id WHERE o.request_id=$1", [t.requestId]))
      .toEqual([{ reason_code: "not_agreed", note: null }]);
  });
});
