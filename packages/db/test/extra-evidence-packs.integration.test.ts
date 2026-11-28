import { reviseV2 } from "./extra-price-v2-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildExtraSourcePack, inspectExtraSourcePack, residentConfirmationStatementV1, verifyExtraSourcePack } from "@jobguard/core";
import { ExtraApprovalRepository, withTenant, type VerifiedTenantContext } from "../src/index.js";
import { loadExtraEvidenceSources } from "../src/extra-evidence-pack-sources.js";
import { assembleExtraSourcePack } from "../src/extra-evidence-pack-repository.js";
import { approvalFixture, cluster, storage, ownerTx, type Cluster } from "./extra-approval-fixtures.js";
import { invalidate } from "./site-extra-evidence-fixtures.js";
let c: Cluster;
beforeAll(async () => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); c = await cluster(); }, 180_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });
it("E5-18 extra sources and shared verifier — issued sources only", async () => {
  const f = await approvalFixture(c);
  const context: VerifiedTenantContext = await f.ctx;
  const loaded = await withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.captured.variationId }));
  const captured = await assembleExtraSourcePack(loaded, storage);
  await expect(assembleExtraSourcePack(loaded, { ...storage, readExactVersion: async () => { throw new Error("exact version unavailable"); }, createUploadUrl: storage.createUploadUrl, createDownloadUrl: storage.createDownloadUrl, deleteExactVersion: storage.deleteExactVersion })).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
  expect(captured.integrity.sources.map(s => s.sourceId.split(":")[0])).toEqual(expect.arrayContaining(["extra_origin", "evidence_object"]));
  expect(captured.integrity.sources.some(s => s.label.includes(residentConfirmationStatementV1))).toBe(true);
  expect(captured.completeApprovalPack).toBe(false);
  const priced = await withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.priced.variationId }));
  expect(priced.sources.map(s => s.sourceId.split(":")[0])).toEqual(expect.arrayContaining(["extra_sor_revision", "extra_pricing_basis"]));
  const pack = buildExtraSourcePack(f.jobId, f.priced.variationId, priced.sources, priced.omissions);
  expect(inspectExtraSourcePack(pack, priced.sources.slice(1)).findings).toContain("Missing original source");
  expect(inspectExtraSourcePack(pack, priced.sources.map((s, i) => i ? s : { ...s, content: "tampered" })).findings).toContain("Content hash mismatch");
  expect(inspectExtraSourcePack(pack, priced.sources.map((s, i) => i ? s : { ...s, version: 2 })).findings).toContain("Wrong source version");
  // A fresh storage read and transaction re-loads real rows, never a template or in-memory projection.
  const loadedAgain = await withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.captured.variationId }));
  const again = await assembleExtraSourcePack(loadedAgain, storage);
  expect(again).toEqual(captured);
  const raw = (await c.admin.query("SELECT net_pence::text n FROM app.extra_sor_revision WHERE tenant_id=$1 AND variation_id=$2", [f.p.tenantId, f.priced.variationId])).rows[0]!.n;
  expect(priced.sources.find(s => s.sourceId.startsWith("extra_sor_revision:"))!.content).toContain(raw);
});
it("E5-19 pending rejected foreign and wrong-version source controls refuse", async () => {
  const f = await approvalFixture(c);
  const context: VerifiedTenantContext = await f.ctx;
  for (const sql of ["UPDATE app.evidence_upload SET state='pending', server_verified_at=NULL WHERE tenant_id=$1 AND id=$2", "UPDATE app.evidence_upload SET state='rejected', rejection_code='SYNTHETIC' WHERE tenant_id=$1 AND id=$2", "UPDATE app.evidence_object SET job_id=$3 WHERE tenant_id=$1 AND id=$2", "UPDATE app.evidence_object SET object_version_id='wrong-version' WHERE tenant_id=$1 AND id=$2"]) {
    await expect(withTenant(c.admin, context, async db => {
      await db.$client.query("SET LOCAL session_replication_role=replica");
      // Specimen rolled back when the source check refuses; never visible to a runtime success path.
      await db.$client.query(sql, sql.includes("$3") ? [f.p.tenantId, f.original.id, f.otherJob] : [f.p.tenantId, f.original.id]);
      return loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.captured.variationId });
    })).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
  }
});
it("E5-19 evidence lifecycle and confirmation limits — issued sources only", async () => {
  const f = await approvalFixture(c);
  const context: VerifiedTenantContext = await f.ctx;
  const query = { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.captured.variationId };
  await expect(withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, { ...query, jobId: f.otherJob }))).rejects.toMatchObject({ code: "EXTRA_SOURCE_NOT_FOUND" });
  const priced = await withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, { ...query, extraId: f.priced.variationId }));
  expect(priced.omissions).toContain("Optional photo absent"); expect(priced.omissions).toContain("Optional confirmation absent");
  await invalidate(c, f, f.original.id);
  await expect(withTenant(c.runtime, context, db => loadExtraEvidenceSources(db, query))).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
});
it("E5-18 tampered stored sources are detected through persisted hashes", async () => {
  const f = await approvalFixture(c);
  const context: VerifiedTenantContext = await f.ctx;
  const db = await c.admin.connect();
  try {
    await db.query("BEGIN"); await db.query("SET LOCAL session_replication_role=replica");
    await db.query("UPDATE app.extra_sor_revision SET quantity='999' WHERE tenant_id=$1 AND variation_id=$2", [f.p.tenantId, f.priced.variationId]);
    await db.query("COMMIT"); // isolated specimen cluster; never a business write
    await expect(withTenant(c.runtime, context, tx => loadExtraEvidenceSources(tx, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.priced.variationId }))).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
  } finally { await db.query("ROLLBACK"); db.release(); }
  // No subsequent success case uses the specimen.
  expect(await ownerTx(c, f.p.tenantId, tx => tx.$client.query("SELECT id FROM app.extra_sor_revision WHERE variation_id=$1", [f.priced.variationId]))).toBeDefined();
});


// Synthetic issued commands create the history; the source reader still uses the existing runtime grants.
const loadPackSources = async (ctx: VerifiedTenantContext, jobId: string, extraId: string) =>
  withTenant(c.runtime, ctx, db => loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId, extraId }));
it("requirement, step actors and outcome are exact persisted versioned sources", async () => {
  const { chainWorld, submitted, approveInput, newToken, emailOf } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), ctx = await w.ctx, repo = new ExtraApprovalRepository(c.runtime);
  const s = await submitted(c, w, 150000);
  const before = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(before.omissions.join(" ")).toContain("pending; 0/3");
  const frozen = buildExtraSourcePack(s.jobId, s.extraId, before.sources, before.omissions);
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, w.members.supervisor.member), w.members.supervisor.member, approveInput(s, 0));
  await repo.approveExtraStep(await testActorContext(c.admin, ctx, w.supervisor2.member), w.supervisor2.member, approveInput(s, 1));
  const token = newToken(), recipient = await emailOf(c, w, w.members.client_approver.member.membershipId);
  const sent = await repo.issueClientApproval(await testActorContext(c.admin, ctx, w.members.surveyor.member), w.members.surveyor.member, { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
    approverMembershipId: w.members.client_approver.member.membershipId, recipient, linkToken: token, expiresAt: new Date(Date.now() + 3600_000) });
  await repo.revokeClientApproval(await testActorContext(c.admin, ctx, w.members.owner.member), w.members.owner.member, { version: "revoke-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, linkId: sent.linkId });
  const decide = async (linkToken: string) => repo.decideClientApproval(await testActorContext(c.admin, ctx, w.members.client_approver.member), w.members.client_approver.member, { version: "decide-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
    linkToken, email: recipient, revisionHash: s.hash, netPence: s.net, decision: "approve", fictionalRoleName: "Fictional Approver", actualTesterReference: "synthetic-tester" });
  await expect(decide(token)).rejects.toMatchObject({ code: "LINK_REVOKED" });
  const revoked = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(revoked.omissions.join(" ")).toContain("pending; 2/3");
  const replacement = newToken();
  await repo.issueClientApproval(await testActorContext(c.admin, ctx, w.members.surveyor.member), w.members.surveyor.member, { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
    approverMembershipId: w.members.client_approver.member.membershipId, recipient, linkToken: replacement, expiresAt: new Date(Date.now() + 3600_000) });
  await decide(replacement);
  const approved = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(approved.omissions.join(" ")).not.toContain("Approval not complete");
  const request = approved.sources.find(x => x.sourceId === `extra_approval_request:${s.requestId}`)!;
  expect(JSON.parse(request.content)).toMatchObject({ id: s.requestId, revision_hash: s.hash, requirement: { version: "extra-approval-requirement.v1" } });
  const steps = approved.sources.filter(x => x.sourceId.startsWith("extra_approval_step_fact:"));
  expect(steps.map(x => JSON.parse(x.content).actor_kind)).toEqual(["member", "member", "client_approver"]);
  expect(JSON.parse(steps[2]!.content).actor_membership_id).toBe(w.members.client_approver.member.membershipId);
  const pack = buildExtraSourcePack(s.jobId, s.extraId, approved.sources, approved.omissions);
  expect(pack.completeApprovalPack).toBe(false);
  expect(frozen.integrity.manifest.omissions!.join(" ")).toContain("pending; 0/3");
  expect(JSON.stringify(pack)).not.toContain(recipient);
  expect(JSON.stringify(pack)).not.toContain(replacement);
  expect(JSON.stringify(pack)).not.toContain("synthetic-tester");
  for (const source of [request, ...steps]) {
    expect(inspectExtraSourcePack(pack, approved.sources.map(x => x === source ? { ...x, content: x.content + "edited" } : x)).findings).toContain("Content hash mismatch");
    const removed = structuredClone(pack);
    removed.integrity.sources = removed.integrity.sources.filter(x => x.sourceId !== source.sourceId);
    expect(verifyExtraSourcePack(JSON.stringify(removed)).findings).toContain("Missing original source");
  }
  // A later revision has a new request identity; it cannot satisfy the earlier manifest.
  await repo.reviseExtra(await testActorContext(c.admin, ctx, w.members.surveyor.member), w.members.surveyor.member, await reviseV2(c, { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 160000 }));
  const revised = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(inspectExtraSourcePack(pack, revised.sources).findings).toContain("Missing original source");
  expect(revised.omissions.join(" ")).toContain("pending; 0/3");
});
it("withdrawn and rejected requests remain explicit and cannot acquire a later approval", async () => {
  const { chainWorld, submitted, approveInput } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), ctx = await w.ctx, repo = new ExtraApprovalRepository(c.runtime);
  for (const kind of ["withdrawn", "rejected"] as const) {
    const s = await submitted(c, w, 40000);
    if (kind === "withdrawn") await repo.withdrawExtra(await testActorContext(c.admin, ctx, w.supervisor2.member), w.supervisor2.member, { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, reasonCode: "not_done" });
    else await repo.rejectExtra(await testActorContext(c.admin, ctx, w.supervisor2.member), w.supervisor2.member, { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "not_done" });
    await expect(repo.approveExtraStep(await testActorContext(c.admin, ctx, w.members.supervisor.member), w.members.supervisor.member, approveInput(s, 0))).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
    const loaded = await loadPackSources(ctx, s.jobId, s.extraId);
    expect(loaded.omissions.join(" ")).toContain(`is ${kind}; 0/1`);
    expect(JSON.parse(loaded.sources.find(x => x.sourceId.startsWith("extra_approval_outcome:"))!.content).kind).toBe(kind);
    expect(buildExtraSourcePack(s.jobId, s.extraId, loaded.sources, loaded.omissions).completeApprovalPack).toBe(false);
  }
});
it("foreign step sources cannot replace a bound fact, and missing required facts stay incomplete", async () => {
  const { chainWorld, submitted, approveInput } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), other = await chainWorld(c), ctx = await w.ctx;
  const repo = new ExtraApprovalRepository(c.runtime);
  const s = await submitted(c, w, 40000), sameTenant = await submitted(c, w, 40000), foreign = await submitted(c, other, 40000);
  for (const [world, item] of [[w, s], [w, sameTenant], [other, foreign]] as const)
    await repo.approveExtraStep(await testActorContext(c.admin, await world.ctx, world.supervisor2.member), world.supervisor2.member, approveInput(item, 0));
  const loaded = await loadPackSources(ctx, s.jobId, s.extraId);
  const pack = buildExtraSourcePack(s.jobId, s.extraId, loaded.sources, loaded.omissions);
  const bound = loaded.sources.find(x => x.sourceId.startsWith("extra_approval_step_fact:"))!;
  for (const [world, item] of [[w, sameTenant], [other, foreign]] as const) {
    const swapped = (await loadPackSources(await world.ctx, item.jobId, item.extraId)).sources.find(x => x.sourceId.startsWith("extra_approval_step_fact:"))!;
    expect(inspectExtraSourcePack(pack, loaded.sources.map(x => x === bound ? swapped : x)).findings).toContain("Missing original source");
    // Forging the source envelope's identity still leaves the wrong persisted content hash.
    expect(inspectExtraSourcePack(pack, loaded.sources.map(x => x === bound ? { ...bound, content: swapped.content } : x)).findings).toContain("Content hash mismatch");
  }
  await expect(loadPackSources(ctx, foreign.jobId, foreign.extraId)).rejects.toMatchObject({ code: "EXTRA_SOURCE_NOT_FOUND" });
  await expect(loadPackSources(ctx, sameTenant.jobId, s.extraId)).rejects.toMatchObject({ code: "EXTRA_SOURCE_NOT_FOUND" });
  // Corrupt isolated specimen, rolled back after proving an approved outcome cannot hide a missing step.
  const sentinel = new Error("rollback specimen");
  await expect(withTenant(c.admin, ctx, async db => {
    await db.$client.query("SET LOCAL session_replication_role=replica");
    await db.$client.query("DELETE FROM app.extra_approval_step_fact WHERE tenant_id=$1 AND request_id=$2", [w.p.tenantId, s.requestId]);
    const missing = await loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: s.jobId, extraId: s.extraId });
    expect(missing.omissions.join(" ")).toContain("is approved; 0/1 required steps recorded");
    expect(buildExtraSourcePack(s.jobId, s.extraId, missing.sources, missing.omissions).completeApprovalPack).toBe(false);
    throw sentinel;
  })).rejects.toBe(sentinel);
});

// EP-CC-S1 (0784): a free-text extra priced under pricing contract v2 carries the basis of its selected binding, with the binding, the priced revision and
// any basis evidence, through the loaded sources and the assembled pack.
const basisRows = async (extraId: string) => (await c.admin.query("SELECT id,binding_id,basis_hash,revision FROM app.extra_pricing_basis WHERE variation_id=$1 ORDER BY revision", [extraId])).rows;
const ids = (loaded: { sources: Array<{ sourceId: string }> }) => loaded.sources.map(s => s.sourceId);
it("a first quoted price with evidence on a free-text capture packs its basis, binding, revision and evidence bytes", async () => {
  const f = await approvalFixture(c), context: VerifiedTenantContext = await f.ctx, repo = new ExtraApprovalRepository(c.runtime);
  const { photo } = await import("./site-extra-evidence-fixtures.js");
  const unpriced = await loadPackSources(context, f.jobId, f.captured.variationId);
  expect(unpriced.omissions).toContain("Confirmed price absent; no commercial approval authority");
  const upload = await photo(c, { ctx: f.ctx, jobId: f.jobId });
  const evidenceId = (await c.admin.query("SELECT id FROM app.evidence_object WHERE upload_id=$1", [upload.id])).rows[0]!.id as string;
  const surveyor = f.members.surveyor.member;
  const priced = await repo.priceExtra(await testActorContext(c.admin, context, surveyor), surveyor, { version: "price-extra.v2", commandId: randomUUID(), jobId: f.jobId, extraId: f.captured.variationId,
    basis: { kind: "surveyor_quoted", netPence: 4200, method: "quotation", note: "Fictional supplier quotation", evidenceId } });
  const [basis] = await basisRows(f.captured.variationId);
  const loaded = await loadPackSources(context, f.jobId, f.captured.variationId);
  expect(loaded.omissions.join(" ")).not.toContain("Confirmed price absent");
  expect(ids(loaded)).toEqual(expect.arrayContaining([`extra_approval_revision_binding:${priced.bindingId}`, `variation_revision:${priced.revisionId}`, `extra_pricing_basis:${basis.id}`, `evidence_object:${evidenceId}`]));
  const row = JSON.parse(loaded.sources.find(s => s.sourceId === `extra_pricing_basis:${basis.id}`)!.content);
  expect(row).toMatchObject({ binding_id: priced.bindingId, basis_hash: basis.basis_hash, pricing_basis: "surveyor_quoted", command_version: "price-extra.v2", net_pence: "4200",
    quote_method: "quotation", basis_note: "Fictional supplier quotation", basis_evidence_id: evidenceId });
  expect(loaded.originalObjects.map(o => o.sourceId)).toContain(`evidence_object:${evidenceId}`);
  const pack = await assembleExtraSourcePack(loaded, storage);
  const evidence = pack.integrity.sources.find(s => s.sourceId === `evidence_object:${evidenceId}`)!;
  expect(Buffer.from(JSON.parse(evidence.content).originalBytesBase64, "base64").length).toBeGreaterThan(0);
  // Omissions (approval absent, holds) always report a missing source; the basis itself verifies, and editing or dropping it is detected.
  const verified = verifyExtraSourcePack(JSON.stringify(pack)).findings;
  expect(verified).not.toContain("Content hash mismatch"); expect(verified).not.toContain("Wrong source version");
  expect(inspectExtraSourcePack(pack, loaded.sources.map(x => x.sourceId === `extra_pricing_basis:${basis.id}` ? { ...x, content: x.content.replace("Fictional supplier quotation", "Edited quotation") } : x)).findings).toContain("Content hash mismatch");
  expect(inspectExtraSourcePack(pack, loaded.sources.filter(x => x.sourceId !== `extra_pricing_basis:${basis.id}`)).findings).toContain("Missing original source");
  // An invalidated basis evidence item, a basis whose stored hash no longer matches its columns, and a binding whose revision changed all refuse.
  const sentinel = new Error("rollback specimen");
  for (const sql of ["UPDATE app.extra_pricing_basis SET basis_note='Edited after pricing' WHERE tenant_id=$1 AND id=$2", "UPDATE app.extra_pricing_basis SET net_pence=4201 WHERE tenant_id=$1 AND id=$2",
    "UPDATE app.variation_revision SET signed_delta_pence=4201 WHERE tenant_id=$1 AND id=(SELECT b.variation_revision_id FROM app.extra_approval_revision_binding b JOIN app.extra_pricing_basis p ON(p.tenant_id,p.binding_id)=(b.tenant_id,b.id) WHERE p.tenant_id=$1 AND p.id=$2)"]) {
    await expect(withTenant(c.admin, context, async db => {
      await db.$client.query("SET LOCAL session_replication_role=replica");
      await db.$client.query(sql, [f.p.tenantId, basis.id]);
      await loadExtraEvidenceSources(db, { version: "extra-source-query.v1", jobId: f.jobId, extraId: f.captured.variationId });
      throw sentinel;
    }), sql).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
  }
  await invalidate(c, f, evidenceId);
  await expect(loadPackSources(context, f.jobId, f.captured.variationId)).rejects.toMatchObject({ code: "EXTRA_SOURCE_INVALID" });
});
it("a first rate-code price on a free-text capture packs the rate, quantities and adjustment of its basis", async () => {
  const { chainWorld, newJob, raiseOn } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), ctx = await w.ctx, repo = new ExtraApprovalRepository(c.runtime), surveyor = w.members.surveyor.member;
  const jobId = await newJob(c, w), extraId = await raiseOn(c, w, jobId);
  const priced = await repo.priceExtra(await testActorContext(c.admin, ctx, surveyor), surveyor, { version: "price-extra.v2", commandId: randomUUID(), jobId, extraId, basis: { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "2" } });
  const [basis] = await basisRows(extraId);
  const loaded = await loadPackSources(ctx, jobId, extraId);
  expect(loaded.omissions.join(" ")).not.toContain("Confirmed price absent");
  expect(loaded.omissions.join(" ")).toContain("Approval request absent");
  expect(JSON.parse(loaded.sources.find(s => s.sourceId === `extra_pricing_basis:${basis.id}`)!.content)).toMatchObject({ binding_id: priced.bindingId, basis_hash: basis.basis_hash,
    pricing_basis: "server_sor", sor_code: "REPAIR-DOOR", rate_pence: "10000", adjustment_numerator: "-35", adjustment_denominator: "1000", coverage: "excess",
    instructed_quantity: "1", claimed_quantity: "2", priced_quantity: "1", net_pence: "9650", basis_evidence_id: null });
  expect(JSON.parse(loaded.sources.find(s => s.sourceId === `variation_revision:${priced.revisionId}`)!.content)).toMatchObject({ signed_delta_pence: "9650" });
  expect(loaded.sources.some(s => s.sourceId.startsWith("extra_sor_revision:"))).toBe(false);
  const pack = await assembleExtraSourcePack(loaded, storage);
  expect(pack.integrity.sources.map(s => s.sourceId)).toContain(`extra_pricing_basis:${basis.id}`);
});
it("a revision packs the revised binding's basis and its answered request, not the first price's basis", async () => {
  const { chainWorld, submitted, approveInput } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), ctx = await w.ctx, repo = new ExtraApprovalRepository(c.runtime), surveyor = w.members.surveyor.member;
  const s = await submitted(c, w, 40000);
  const firstLoaded = await loadPackSources(ctx, s.jobId, s.extraId), [first] = await basisRows(s.extraId);
  expect(ids(firstLoaded)).toContain(`extra_pricing_basis:${first.id}`);
  const firstPack = buildExtraSourcePack(s.jobId, s.extraId, firstLoaded.sources, firstLoaded.omissions);
  await repo.rejectExtra(await testActorContext(c.admin, ctx, w.supervisor2.member), w.supervisor2.member, { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "not_done" });
  const revised = await repo.reviseExtra(await testActorContext(c.admin, ctx, surveyor), surveyor, { version: "revise-extra.v2", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId,
    basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "2" }, reason: "response_to_rejection", answersRequestId: s.requestId });
  const [, second] = await basisRows(s.extraId);
  expect(second.binding_id).toBe(revised.bindingId);
  const loaded = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(ids(loaded)).toEqual(expect.arrayContaining([`extra_pricing_basis:${second.id}`, `extra_approval_revision_binding:${revised.bindingId}`, `extra_approval_request:${revised.requestId}`]));
  expect(ids(loaded)).not.toContain(`extra_pricing_basis:${first.id}`);
  expect(JSON.parse(loaded.sources.find(s => s.sourceId === `extra_pricing_basis:${second.id}`)!.content)).toMatchObject({ command_version: "revise-extra.v2", revision: 2, sor_code: "CLEAR-GUTTER",
    net_pence: "676", revision_reason: "response_to_rejection", answers_request_id: s.requestId, basis_hash: second.basis_hash });
  expect(JSON.parse(loaded.sources.find(s => s.sourceId === `extra_approval_request:${revised.requestId}`)!.content)).toMatchObject({ binding_id: revised.bindingId, net_pence: 676 });
  // The earlier pack's basis cannot satisfy the revised sources.
  expect(inspectExtraSourcePack(firstPack, loaded.sources).findings).toContain("Missing original source");
  const pack = await assembleExtraSourcePack(loaded, storage);
  expect(pack.integrity.sources.map(s => s.sourceId)).toContain(`extra_pricing_basis:${second.id}`);
});
it("a free-text extra submitted before it is priced still packs its capture with missing-price and incomplete-approval omissions", async () => {
  const { chainWorld, submitted } = await import("./extra-approval-chain-fixtures.js");
  const w = await chainWorld(c), ctx = await w.ctx;
  const s = await submitted(c, w, null);
  expect((await c.admin.query("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [s.requestId])).rows).toEqual([{ binding_id: null }]);
  const loaded = await loadPackSources(ctx, s.jobId, s.extraId);
  expect(loaded.omissions).toContain("Confirmed price absent; no commercial approval authority");
  expect(loaded.omissions.join(" ")).toContain(`Approval not complete: request ${s.requestId} is pending`);
  expect(ids(loaded)).toEqual(expect.arrayContaining([`extra_origin:${s.extraId}`, `extra_approval_request:${s.requestId}`]));
  expect(ids(loaded).some(id => /^(extra_approval_revision_binding|extra_pricing_basis|variation_revision):/u.test(id))).toBe(false);
  const pack = await assembleExtraSourcePack(loaded, storage);
  expect(pack.completeApprovalPack).toBe(false);
  expect(pack.integrity.manifest.omissions).toContain("Confirmed price absent; no commercial approval authority");
});
