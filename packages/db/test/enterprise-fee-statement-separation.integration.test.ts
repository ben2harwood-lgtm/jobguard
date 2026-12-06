import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { EnterpriseFeeRepository } from "../src/index.js";
import { cluster, code, world, type World } from "./contractor-billing-fixtures.js";

// CI ONLY. EP-C5 gap "company of POST statements/[action]": the statement route's write actions
// (derive, prepare, approve, dispute, post, simulate-invoice; derive-northside names no id and is proved in
// northside-hosted-agreement.integration.test.ts) driven by another company's finance session
// against this company's agreement, statement and authorisation. Each is refused with the same domain code
// as for an id that does not exist, and no fee row, receipt, audit event or authorisation changes in any
// company. A success control per action proves the inputs were valid for their own company.
let c: Awaited<ReturnType<typeof cluster>>;
beforeAll(async () => { c = await cluster(); }, 240000);
afterAll(async () => { await c?.close(); });

async function agreement(w: World) {
  const id = randomUUID();
  await c.admin.query(`INSERT INTO app.enterprise_agreement_version(tenant_id,id,agreement_ref,rate_numerator,rate_denominator,basis,policy_version,effective_from,end_of_job_check,content_hash,environment,operations_actor_ref)
    VALUES($1,$2,'fictional-separation',1,10,'on_payment','enterprise_site_capture_policy_v1','2000-01-01T00:00:00Z',false,$3,'synthetic_demo','operations:fictional')`, [w.w.p.tenantId, id, "c".repeat(64)]);
  return id;
}
const period = async () => (await c.admin.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'Europe/London','YYYY-MM') p")).rows[0].p as string;
const later = (minutes = 30) => new Date(Date.now() + minutes * 60_000).toISOString();

async function company() {
  const w = await world(c), repo = new EnterpriseFeeRepository(c.runtime), agreementId = await agreement(w), p = await period();
  await w.repo.import(w.ctx, w.session, w.s.jobId, w.importInput([await w.invoice(), w.event("paid", { effectiveAt: "2026-10-03T12:00:00Z",
    reconciliationId: `r-${randomUUID()}`, amount: { netPence: 41667, vatPence: 8333, grossPence: 50000 } })]));
  const as = (other: { w: World }) => ({ ctx: other.w.ctx, session: other.w.session });
  const derive = (by = as({ w }), agreementVersionId = agreementId) =>
    repo.derive(by.ctx, by.session, { version: "enterprise-fee-derive.v1", commandId: randomUUID(), agreementVersionId, period: p });
  const prepare = (by = as({ w })) => repo.prepareStatement(by.ctx, by.session, { version: "enterprise-fee-prepare-statement.v1", commandId: randomUUID(), period: p });
  const approve = (statementId: string, contentHash: string, totalDeltaPence: number, by = as({ w })) =>
    repo.approveStatement(by.ctx, by.session, { version: "enterprise-fee-approve-statement.v1", commandId: randomUUID(), statementId, contentHash, totalDeltaPence, expiresAt: later() });
  const dispute = (statementId: string, by = as({ w })) =>
    repo.disputeStatement(by.ctx, by.session, { version: "enterprise-fee-dispute-statement.v1", commandId: randomUUID(), statementId, reasonCode: "line_disputed" });
  const post = (statementId: string, authorizationId: string, by = as({ w })) =>
    repo.postStatement(by.ctx, by.session, { version: "enterprise-fee-post-statement.v1", commandId: randomUUID(), statementId, authorizationId });
  const simulate = (statementId: string, authorizationId: string, by = as({ w })) =>
    repo.simulateInvoice(by.ctx, by.session, { version: "enterprise-fee-simulate-invoice.v1", commandId: randomUUID(), statementId, authorizationId }, "synthetic_demo");
  return { w, repo, agreementId, p, as, derive, prepare, approve, dispute, post, simulate };
}

// Every row of the fee book, its approvals and disputes, command receipts, audit and authorisations, in every company.
const tables = ["app.enterprise_fee_derivation", "app.enterprise_fee_contribution", "app.enterprise_fee_statement", "app.enterprise_fee_statement_section",
  "app.enterprise_fee_statement_approval", "app.enterprise_fee_statement_dispute", "app.platform_enterprise_fee", "app.platform_enterprise_fee_line",
  "app.action_authorization", "app.decision", "app.decision_resolution", "app.command_receipt", "app.audit_event"];
async function snapshot() {
  const out: Record<string, string> = {};
  for (const table of tables) out[table] = (await c.admin.query(`SELECT count(*)::text || ':' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) s FROM ${table} t`)).rows[0].s;
  return out;
}

it("another company cannot derive from this company's agreement, nor approve, dispute, post or simulate-invoice its statement", async () => {
  const mine = await company(), other = await company(), them = mine.as(other);
  await mine.derive();
  const { statementId } = await mine.prepare();
  const statement = await mine.repo.readStatement(mine.w.ctx, mine.w.session, statementId);
  // A second statement month is not needed: an approval is made here, so post and simulate-invoice have a real authorisation to steal.
  const { authorizationId } = await mine.approve(statementId, statement.contentHash, statement.totalDeltaPence);
  const before = await snapshot();

  const absent = randomUUID();
  const attacks: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    ["derive", () => mine.derive(them, mine.agreementId), () => mine.derive(them, absent)],
    ["approve", () => mine.approve(statementId, statement.contentHash, statement.totalDeltaPence, them), () => mine.approve(absent, statement.contentHash, statement.totalDeltaPence, them)],
    ["dispute", () => mine.dispute(statementId, them), () => mine.dispute(absent, them)],
    ["post", () => mine.post(statementId, authorizationId, them), () => mine.post(absent, authorizationId, them)],
    ["simulate-invoice", () => mine.simulate(statementId, authorizationId, them), () => mine.simulate(absent, authorizationId, them)],
  ];
  const outcomes: Record<string, [unknown, unknown]> = {};
  // Start each request only when its rejection handler can be attached immediately.
  for (const [action, real, missing] of attacks) outcomes[action] = [await code(real()), await code(missing())];
  // No existence oracle: a real id of another company and an absent id get the same domain refusal.
  expect(outcomes).toEqual({
    derive: ["FEE_NOT_FOUND", "FEE_NOT_FOUND"],
    approve: ["FEE_NOT_FOUND", "FEE_NOT_FOUND"],
    dispute: ["FEE_NOT_FOUND", "FEE_NOT_FOUND"],
    post: ["FEE_NOT_FOUND", "FEE_NOT_FOUND"],
    "simulate-invoice": ["FEE_NOT_FOUND", "FEE_NOT_FOUND"],
  });
  expect(await snapshot()).toEqual(before);

  // Prepare names no id: another company's prepare sees only its own derivations, never this company's.
  expect(await code(other.prepare())).toBe("FEE_NOT_FOUND");
  expect(await snapshot()).toEqual(before);
  await other.derive();
  const theirs = await other.repo.readStatement(other.w.ctx, other.w.session, (await other.prepare()).statementId);
  const mineDerivations = new Set(statement.sections.map(s => s.derivationId));
  expect(theirs.sections.length).toBeGreaterThan(0);
  for (const section of theirs.sections) expect(mineDerivations.has(section.derivationId)).toBe(false);

  // Success controls: each refused input works for its own company.
  expect(await mine.repo.readPostings(mine.w.ctx, mine.w.session, statementId)).toEqual([]);
  expect(await mine.simulate(statementId, authorizationId)).toMatchObject({ statementId, authorizationId, totalPence: statement.totalDeltaPence });
  expect(await mine.post(statementId, authorizationId)).toMatchObject({ statementId, replayed: true });
  expect(await mine.derive()).toMatchObject({ derivationId: expect.any(String) });
});

it("another company's finance cannot approve or dispute a prepared, unapproved statement, and its own approval still works", async () => {
  const mine = await company(), other = await company(), them = mine.as(other);
  await mine.derive();
  const { statementId } = await mine.prepare();
  const statement = await mine.repo.readStatement(mine.w.ctx, mine.w.session, statementId);
  const before = await snapshot();
  expect(await code(mine.approve(statementId, statement.contentHash, statement.totalDeltaPence, them))).toBe("FEE_NOT_FOUND");
  expect(await code(mine.dispute(statementId, them))).toBe("FEE_NOT_FOUND");
  expect(await snapshot()).toEqual(before);
  const { authorizationId } = await mine.approve(statementId, statement.contentHash, statement.totalDeltaPence);
  expect(await code(mine.post(statementId, authorizationId, them))).toBe("FEE_NOT_FOUND");
  // Their own approved statement with this company's authorisation: the authorisation lookup is tenant-bound too,
  // and answers exactly as for an absent authorisation.
  await other.derive();
  const theirs = await other.prepare(), theirStatement = await other.repo.readStatement(other.w.ctx, other.w.session, theirs.statementId);
  await other.approve(theirs.statementId, theirStatement.contentHash, theirStatement.totalDeltaPence);
  const stolen = await snapshot();
  const authAttempts = [await code(other.post(theirs.statementId, authorizationId)), await code(other.post(theirs.statementId, randomUUID())),
    await code(other.simulate(theirs.statementId, authorizationId)), await code(other.simulate(theirs.statementId, randomUUID()))];
  expect(new Set(authAttempts).size).toBe(1);
  expect(authAttempts[0]).toBe("STATEMENT_AUTHORITY_INVALID");
  expect(await snapshot()).toEqual(stolen);
  expect(await mine.post(statementId, authorizationId)).toMatchObject({ statementId, replayed: false, journals: 1 });
  // Dispute control on a fresh company's prepared statement (a disputed statement cannot then be approved).
  const disputed = await company();
  await disputed.derive();
  const prepared = await disputed.prepare();
  expect(await code(disputed.dispute(prepared.statementId, disputed.as(other)))).toBe("FEE_NOT_FOUND");
  expect(await disputed.dispute(prepared.statementId)).toMatchObject({ disputeId: expect.any(String) });
});
