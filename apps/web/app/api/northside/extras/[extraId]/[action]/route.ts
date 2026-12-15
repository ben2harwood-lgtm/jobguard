import "server-only";
import type { VerifiedTenantContext } from "@jobguard/db";
import { z } from "zod";
import { randomBytes, randomUUID } from "node:crypto";
import { ExtraApprovalRepository, northsideApprovalArtifact, northsideExtras, northsideRateCard, northsideRun, withTenant } from "@jobguard/db";
import { DemoError, bodyOf, demoActor, demoContext, failure, json, requireOrigin, parseDemoBody } from "../../../../../lib/northside-server";
import { identityApplication } from "../../../../../lib/identity-server";
import { CLIENT_APPROVAL_LIFETIME_MS } from "../../../../../lib/northside-client-link-policy";

const uuid = (value: unknown): string => { if (typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) return value.toLowerCase(); throw new DemoError("INVALID_COMMAND", 422); };
/** One route per step of the journey, each a thin call into the merged ENT-5b commands. The role gates here are only a courtesy: the database routines refuse anyone without the grant. */
export async function POST(request: Request, context: { params: Promise<{ extraId: string; action: string }> }) {
  try {
    requireOrigin(request);
    const { pool, member, role, sessionId } = await demoActor();
    const tenant: VerifiedTenantContext = await demoContext(pool, sessionId);
    const { extraId: rawExtra, action } = await context.params, extraId = uuid(rawExtra);
    const common = { version: z.literal("northside-command.v1"), jobId: z.guid({ error: "Invalid uuid" }), commandId: z.guid({ error: "Invalid uuid" }).optional() };
    if (action === "send" && role !== "surveyor" && role !== "commercial_manager") throw new DemoError("PERMISSION_DENIED", 403);
    const boundSchema = z.object({ ...common, requestId: z.guid({ error: "Invalid uuid" }), revisionHash: z.string().regex(/^[a-f0-9]{64}$/u), netPence: z.number().int().positive().max(1_000_000_000_000), stepIndex: z.number().int().nonnegative().optional() }).strict();
    const rejectSchema = boundSchema.extend({ stepIndex: z.number().int().min(0).max(20), reasonCode: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/u) });
    // 0791: the request on screen (null while the extra is only logged); a newer request since is STALE_REVISION, never withdrawn unseen.
    const withdrawSchema = z.object({ ...common, reasonCode: z.enum(["not_done", "raised_in_error", "resident_cancelled", "already_on_order", "included_in_rate"]), requestId: z.guid({ error: "Invalid uuid" }).nullable() }).strict();
    // EP-CC-S2a: the surveyor says whether the priced binding on screen is really extra (docs/contracts/extra-entitlement-v1.md).
    const entitlementSchema = z.object({ ...common, bindingId: z.guid({ error: "Invalid uuid" }), workOrderRevisionId: z.guid({ error: "Invalid uuid" }), expectedDecisionNumber: z.number().int().min(0).max(1_000_000), outcome: z.enum(["additional", "included_in_order", "included_in_rate", "unclear"]),
      reasonCode: z.enum(["not_on_order", "quantity_exceeds_order", "different_location", "separate_visit", "ancillary_to_ordered_item", "same_as_ordered_item", "needs_client_instruction"]),
      rationale: z.string().min(1).max(500).refine(v => v.trim().length > 0) }).strict();
    const priceSchema = z.object({ ...common, quantity: z.number().int().min(1).max(1000), sorCode: z.string().min(1).max(100) }).strict();
    // A revision names the request it answers (the one on screen), so an identical HTTP retry rebuilds the identical command.
    const reviseSchema = priceSchema.extend({ requestId: z.guid({ error: "Invalid uuid" }) }).strict();
    // #1158: a held price (one that no longer matches the current order) is priced again in place. It names the request it answers and the order
    // revision on screen; the database refuses a stale one, and decides whether the request still needs repricing.
    // Its reasons are revise-extra.v2's four (db revisionReasons); the command's own schema checks them again.
    // The measure is v2 decimal text (as the contractor price route takes it), so a 10.5 m claim can be corrected without rounding.
    const correctSchema = z.object({ ...common, sorCode: z.string().min(1).max(80), quantityText: z.string().regex(/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/u).refine(q => /[1-9]/u.test(q)),
      requestId: z.guid({ error: "Invalid uuid" }), workOrderRevisionId: z.guid({ error: "Invalid uuid" }),
      reason: z.enum(["response_to_rejection", "quantity_corrected", "rate_corrected", "pricing_error"]) }).strict();
    const body = action === "price" ? parseDemoBody(priceSchema, await bodyOf(request))
      : action === "revise" ? parseDemoBody(reviseSchema, await bodyOf(request))
      : action === "correct" ? parseDemoBody(correctSchema, await bodyOf(request))
      : action === "reject" ? parseDemoBody(rejectSchema, await bodyOf(request))
      : action === "withdraw" ? parseDemoBody(withdrawSchema, await bodyOf(request))
      : action === "entitlement" ? parseDemoBody(entitlementSchema, await bodyOf(request))
      : action === "approve" || action === "send" ? parseDemoBody(boundSchema, await bodyOf(request))
      : parseDemoBody(z.object(common).strict(), await bodyOf(request));
    const jobId = uuid(body.jobId), commandId = body.commandId ?? randomUUID();
    const repo = new ExtraApprovalRepository(pool);
    // The v2 result's basis summary always carries the database's net (a late price or a revision answers with the new request instead).
    const covered = async (job: string) => withTenant(pool, tenant, async db => (await db.$client.query<{ allowed: boolean }>(
      "SELECT app.xa_covers($1,ARRAY['surveyor']::text[],$2,'extra.price') IS NOT NULL AS allowed", [member.membershipId, job])).rows[0]?.allowed === true);
    const current = async () => { const found = (await northsideExtras(pool, member, role, tenant)).find(x => x.extraId === extraId && x.jobId === jobId); if (!found) throw new DemoError("NOT_FOUND", 404); return found; };
    if (action === "revise") {
      if (role !== "surveyor") throw new DemoError("PERMISSION_DENIED", 403);
      const price = parseDemoBody(reviseSchema, body), answersRequestId = uuid(price.requestId);
      if (!await covered(jobId)) throw new DemoError("PERMISSION_DENIED", 403);
      // Pricing contract v2: the database prices the rate code from the bound rate list and tendered adjustment, and records why the price
      // changed and which request it answers. Both come only from the request the browser sent and that request's own recorded outcome,
      // which never changes once decided; never from the extra's current state, which a successful revision moves on. So an identical
      // retry of a committed revision sends the identical command and replays its stored answer. No money is computed here.
      const answered = await withTenant(pool, tenant, async db => (await db.$client.query<{ kind: string | null }>(
        `SELECT o.kind FROM app.extra_approval_request q LEFT JOIN app.extra_approval_outcome o ON(o.tenant_id,o.request_id)=(q.tenant_id,q.id)
         WHERE q.tenant_id=$1 AND q.id=$2 AND q.job_id=$3 AND q.variation_id=$4`, [tenant.tenantId, answersRequestId, jobId, extraId])).rows[0]);
      if (!answered) throw new DemoError("NOT_FOUND", 404);
      const result = await repo.reviseExtra(tenant, member, { version: "revise-extra.v2", commandId, jobId, extraId, basis: { kind: "server_sor", sorCode: price.sorCode, claimedQuantity: String(price.quantity) },
        reason: answered.kind === "rejected" ? "response_to_rejection" : "quantity_corrected", answersRequestId });
      return json({ version: "northside-revised.v1", environment: "synthetic_demo", realExternalActions: 0, netPence: (result.basis as { netPence: number }).netPence, result });
    }
    if (action === "correct") {
      if (role !== "surveyor") throw new DemoError("PERMISSION_DENIED", 403);
      const c = parseDemoBody(correctSchema, body);
      if (!await covered(jobId)) throw new DemoError("PERMISSION_DENIED", 403);
      // The browser's command id is required for an exact replay: a retry of an uncertain answer resends the same body. No money is computed here.
      if (!body.commandId) throw new DemoError("INVALID_COMMAND", 422);
      const result = await repo.correctHeldExtra(tenant, member, { version: "correct-held-extra.v1", commandId, jobId, extraId, answersRequestId: uuid(c.requestId), workOrderRevisionId: uuid(c.workOrderRevisionId),
        basis: { kind: "server_sor", sorCode: c.sorCode, claimedQuantity: c.quantityText }, reason: c.reason });
      return json({ version: "northside-corrected.v1", environment: "synthetic_demo", realExternalActions: 0, netPence: (result.basis as { netPence: number }).netPence, result });
    }
    if (action === "entitlement") {
      if (role !== "surveyor") throw new DemoError("PERMISSION_DENIED", 403);
      const d = parseDemoBody(entitlementSchema, body);
      return json({ version: "northside-entitlement.v1", environment: "synthetic_demo", realExternalActions: 0,
        result: await repo.decideEntitlement(tenant, member, { version: "decide-extra-entitlement.v1", commandId, jobId, extraId, bindingId: uuid(d.bindingId), workOrderRevisionId: uuid(d.workOrderRevisionId), expectedDecisionNumber: d.expectedDecisionNumber, outcome: d.outcome, reasonCode: d.reasonCode, rationale: d.rationale }) });
    }
    if (action === "withdraw") {
      if (!["supervisor", "surveyor", "commercial_manager"].includes(role)) throw new DemoError("PERMISSION_DENIED", 403);
      const { reasonCode, requestId } = parseDemoBody(withdrawSchema, body);
      return json({ version: "northside-withdrawn.v1", environment: "synthetic_demo", realExternalActions: 0,
        result: await repo.withdrawExtra(tenant, member, { version: "withdraw-extra.v1", commandId, jobId, extraId, reasonCode, requestId: requestId === null ? null : uuid(requestId) }) });
    }
    if (action === "reject") {
      const binding = parseDemoBody(rejectSchema, body);
      const queue = await repo.queue(tenant, member.membershipId);
      const eligible = queue.find(q => q.variation_id === extraId && q.job_id === jobId);
      if (eligible) {
        const extra = await current();
        if (binding.requestId !== extra.requestId || binding.revisionHash !== extra.revisionHash || binding.netPence !== extra.netPence || binding.stepIndex !== extra.nextStepIndex || eligible.request_id !== extra.requestId || eligible.step_index !== extra.nextStepIndex) throw new DemoError("STALE_REVISION", 409);
      } else if (!body.commandId) throw new DemoError("PERMISSION_DENIED", 403);
      // Check current authority and displayed revisions before receipt conflicts. A completed
      // step can replay only with an explicit command ID and an actor/type-scoped receipt.
      const receipt = await withTenant(pool, tenant, async db => (await db.$client.query<{ extra_id: string; job_id: string }>(
        `SELECT q.variation_id extra_id,q.job_id FROM app.command_receipt r
         JOIN app.extra_approval_request q ON q.tenant_id=r.tenant_id AND q.id::text=r.result->>'requestId'
         WHERE r.tenant_id=$1 AND r.actor_membership_id=$3 AND r.command_type='RejectExtra' AND r.status='succeeded'
          AND (r.command_id=$2 OR (q.id=$4 AND r.result->>'stepIndex'=$5))`,
        [tenant.tenantId, commandId, member.membershipId, binding.requestId, String(binding.stepIndex)])).rows[0]);
      if (receipt && (receipt.extra_id !== extraId || receipt.job_id !== jobId)) throw new DemoError("COMMAND_CONFLICT", 409);
      if (!eligible && !receipt) throw new DemoError("PERMISSION_DENIED", 403);
      return json({ version: "northside-rejected.v1", environment: "synthetic_demo", realExternalActions: 0,
        result: await repo.rejectExtra(tenant, member, { ...binding, version: "reject-extra.v1", commandId, jobId }) });
    }
    if (action === "price") {
      // Pricing contract v2: the surveyor names the rate code and the total quantity measured; the database prices only the excess over the
      // order at the bound rate and tendered adjustment (exact, half-even). No money is computed here.
      if (role !== "surveyor") throw new DemoError("PERMISSION_DENIED", 403);
      const price = body as typeof body & { quantity: number; sorCode: string };
      const quantity = price.quantity; if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000 || typeof price.sorCode !== "string") throw new DemoError("INVALID_COMMAND", 422);
      if (!await covered(jobId)) throw new DemoError("PERMISSION_DENIED", 403);
      const result = await repo.priceExtra(tenant, member, { version: "price-extra.v2", commandId, jobId, extraId, basis: { kind: "server_sor", sorCode: price.sorCode, claimedQuantity: String(quantity) } });
      return json({ version: "northside-priced.v1", environment: "synthetic_demo", realExternalActions: 0, netPence: (result.basis as { netPence: number }).netPence, result });
    }
    if (action === "submit") return json({ version: "northside-submitted.v1", environment: "synthetic_demo", realExternalActions: 0, result: await repo.submitExtra(tenant, member, { version: "submit-extra.v1", commandId, jobId, extraId }) });
    if (action === "approve") {
      const binding = parseDemoBody(boundSchema.extend({ stepIndex: z.number().int().min(0).max(20) }), body);
      const queue = await repo.queue(tenant, member.membershipId);
      const eligible = queue.find(q => q.variation_id === extraId && q.job_id === jobId);
      if (eligible) {
        const extra = await current();
        if (binding.requestId !== extra.requestId || binding.revisionHash !== extra.revisionHash || binding.netPence !== extra.netPence || binding.stepIndex !== extra.nextStepIndex || eligible.request_id !== extra.requestId || eligible.step_index !== extra.nextStepIndex) throw new DemoError("STALE_REVISION", 409);
      } else if (!body.commandId) throw new DemoError("PERMISSION_DENIED", 403);
      // Check current authority and displayed revisions before receipt conflicts. A completed
      // step can replay only with an explicit command ID and an actor/type-scoped receipt.
      const receipt = await withTenant(pool, tenant, async db => (await db.$client.query<{ extra_id: string; job_id: string }>(
        `SELECT q.variation_id extra_id,q.job_id FROM app.command_receipt r
         JOIN app.extra_approval_request q ON q.tenant_id=r.tenant_id AND q.id::text=r.result->>'requestId'
         WHERE r.tenant_id=$1 AND r.actor_membership_id=$3 AND r.command_type='ApproveExtraStep' AND r.status='succeeded'
          AND (r.command_id=$2 OR (q.id=$4 AND r.result->>'stepIndex'=$5))`,
        [tenant.tenantId, commandId, member.membershipId, binding.requestId, String(binding.stepIndex)])).rows[0]);
      if (receipt && (receipt.extra_id !== extraId || receipt.job_id !== jobId)) throw new DemoError("COMMAND_CONFLICT", 409);
      if (!eligible && !receipt) throw new DemoError("PERMISSION_DENIED", 403);
      return json({ version: "northside-approved.v1", environment: "synthetic_demo", realExternalActions: 0, result: await repo.approveExtraStep(tenant, member, { ...binding, version: "approve-extra-step.v1", commandId, jobId }) });
    }
    if (action === "send") {
      if (role !== "surveyor" && role !== "commercial_manager") throw new DemoError("PERMISSION_DENIED", 403);
      // Owner only (the merged command refuses anyone else). Practice: the message is queued to the fake adapter at a .invalid address and nothing leaves; the owner is shown the link.
      const binding = parseDemoBody(boundSchema, body);
      const extra = await current();
      if (binding.requestId !== extra.requestId || binding.revisionHash !== extra.revisionHash || binding.netPence !== extra.netPence) throw new DemoError("STALE_REVISION", 409);
      if (extra.requestId === null || extra.clientApproverMembershipId === null || extra.clientApproverEmail === null) throw new DemoError("INVALID_TRANSITION", 409);
      const run = await northsideRun(pool, member, tenant);
      if (!run) throw new DemoError("NOT_FOUND", 404);
      const recover = () => northsideApprovalArtifact(pool, member, tenant, commandId);
      const issue = async (prior: Awaited<ReturnType<typeof recover>>) => {
        if (prior && (prior.jobId !== jobId || prior.extraId !== extraId || prior.artifact.requestId !== binding.requestId || prior.revisionHash !== binding.revisionHash || prior.artifact.netPence !== binding.netPence || prior.approverMembershipId !== extra.clientApproverMembershipId || prior.artifact.recipient !== extra.clientApproverEmail)) throw new DemoError("COMMAND_CONFLICT", 409);
        const token = prior?.artifact.token ?? randomBytes(32).toString("base64url");
        const expiresAt = prior ? new Date(prior.artifact.expiresAt) : new Date(Date.now() + CLIENT_APPROVAL_LIFETIME_MS);
        const sent = await repo.issueClientApproval(tenant, member, { version: "issue-client-approval.v1", commandId, jobId, requestId: extra.requestId, approverMembershipId: extra.clientApproverMembershipId, recipient: extra.clientApproverEmail, linkToken: token, signinDigest: identityApplication().provider.digest(`customer-link:${token}`), expiresAt });
        return { token, sent };
      };
      const prior = await recover();
      let issued;
      try { issued = await issue(prior); }
      catch (error) {
        // Concurrent identical first requests may both generate inputs. Reuse the winner after its commit, once.
        if (prior || (error as { code?: string }).code !== "COMMAND_CONFLICT") throw error;
        const winner = await recover(); if (!winner) throw error;
        issued = await issue(winner);
      }
      const { token, sent } = issued;
      return json({ version: "northside-link.v1", environment: "synthetic_demo", realExternalActions: 0, recipient: extra.clientApproverEmail, path: `/customer/sign-in#${tenant.tenantId}/${jobId}/${extra.clientApproverMembershipId}/${token}`, result: sent });
    }
    throw new DemoError("NOT_FOUND", 404);
  } catch (error) { return failure(error); }
}

/** Revision controls need the current stored rates even when no logged extra remains on this job. */
export async function GET(_request: Request, context: { params: Promise<{ extraId: string; action: string }> }) {
  try {
    const { pool, member, role, sessionId } = await demoActor();
    const tenant: VerifiedTenantContext = await demoContext(pool, sessionId);
    const { extraId: rawExtra, action } = await context.params;
    if (action !== "revise") throw new DemoError("NOT_FOUND", 404);
    if (role !== "surveyor") throw new DemoError("PERMISSION_DENIED", 403);
    const extraId = uuid(rawExtra);
    const extra = (await northsideExtras(pool, member, role, tenant)).find(x => x.extraId === extraId);
    if (!extra) throw new DemoError("NOT_FOUND", 404);
    const allowed = await withTenant(pool, tenant, async db => (await db.$client.query<{ allowed: boolean }>(
      "SELECT app.xa_covers($1,ARRAY['surveyor']::text[],$2,'extra.price') IS NOT NULL AS allowed", [member.membershipId, extra.jobId])).rows[0]?.allowed);
    if (!allowed) throw new DemoError("PERMISSION_DENIED", 403);
    return json({ rates: await northsideRateCard(pool, member, extra.jobId, tenant) });
  } catch (error) { return failure(error); }
}
