import { assertV2Recipient, captureV2Delivery, v2PilotCustomerAction } from "./v2-local-catcher.js";
import { createHash } from "node:crypto";
import { commercialOutboundClaimsEnabled } from "./commercial-outbound-pause.js";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { customerSigninLink, outboundActionV1Schema, type OutboundAdapter, type SafeTelemetry } from "./outbox.js";

const claimV1 = z.object({
  action: z.object({ id: z.guid(), authorization_id: z.guid(), adapter: z.string(), provider_effect_key: z.string(),
    action_type: z.string(), recipient: z.string().nullable(), content_hash: z.string(), immutable_content: z.string(),
    aggregate_revision: z.number(), amount_pence: z.union([z.string(), z.number()]).nullable(), currency: z.string().nullable(),
    policy_version: z.string(), authorization_expires_at: z.string(), created_at: z.string() }),
  attempt: z.number().int().positive(), token: z.guid(),
});
const resultV1 = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("succeeded"), providerReference: z.string().min(1).max(300) }).strict(),
  z.object({ kind: z.literal("retryable"), code: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("outcome_unknown"), code: z.string().min(1).max(100) }).strict(),
]);

async function workerActionMatches(client: PoolClient, actionId: string, expectedTenant: string) {
  return (await client.query<{ matches: boolean }>(
    "SELECT app.lp11_worker_action_matches($1::uuid,$2::uuid) AS matches", [actionId, expectedTenant],
  )).rows[0]?.matches === true;
}

/** Worker credentials only. Queue payload supplies an identifier, never authority. */
export class WorkerActionExecutor {
  constructor(private pool: Pool, private adapters: Map<string, OutboundAdapter>, private telemetry: SafeTelemetry, private customerSigninDigest?: (value: string) => string) {}

  async execute(id: string, beforeClaim?: (actionType: string) => void, expectedTenant?: string) {
    z.guid().parse(id);
    // Each checked routine commits before/after the adapter call. No business
    // network call occurs in a transaction, and the claim token fences replay.
    const client = await this.pool.connect();
    let claimed: z.infer<typeof claimV1>;
    let action: z.infer<typeof outboundActionV1Schema>;
    let signinLink: string | undefined;
    let pilotLink = false, pilotRecipient = false;
    try {
      await client.query("BEGIN");
      if (!(await commercialOutboundClaimsEnabled({ $client: client }))) {
        await client.query("ROLLBACK"); return;
      }
      if (expectedTenant !== undefined && !await workerActionMatches(client, id, expectedTenant)) {
        await client.query("ROLLBACK"); return;
      }
      const raw = (await client.query<{ claim: unknown }>(
        "SELECT app.claim_worker_action($1::uuid,$2::text[]) AS claim", [id, [...this.adapters.keys()]],
      )).rows[0]?.claim;
      if (raw == null) { await client.query("COMMIT"); return; }
      if (z.object({ refused: z.literal(true), code: z.literal("AUTHORIZATION_REVOKED") }).strict().safeParse(raw).success) {
        await client.query("COMMIT");
        return { kind: "cancelled" as const, code: "AUTHORIZATION_REVOKED" as const };
      }
      if (z.object({ stale: z.literal(true) }).strict().safeParse(raw).success) {
        await client.query("COMMIT");
        this.telemetry.emit("outbox.unknown_outcome", { actionId: id, reason: "stale_claim" });
        return;
      }
      claimed = claimV1.parse(raw);
      const row = claimed.action;
      action = outboundActionV1Schema.parse({ version: "outbound-action.v1", id: row.id,
        authorizationId: row.authorization_id, adapter: row.adapter, providerEffectKey: row.provider_effect_key,
        actionType: row.action_type, recipient: row.recipient, contentHash: row.content_hash,
        immutableContent: row.immutable_content, aggregateRevision: row.aggregate_revision,
        amountPence: row.amount_pence === null ? null : Number(row.amount_pence), currency: row.currency,
        policyVersion: row.policy_version, authorizationExpiresAt: row.authorization_expires_at });
      if (action.id !== id) throw new Error("WORKER_ACTION_MISMATCH");
      beforeClaim?.(action.actionType);
      // CW-47: the pilot's own customer pairs (v2PilotCustomerAction) name the builder's saved customer; all else stays on the catcher list.
      pilotRecipient = v2PilotCustomerAction(action);
      pilotLink = pilotRecipient && action.adapter === "brevo_customer_link";
      if (!pilotRecipient) assertV2Recipient(action.recipient);
      if (createHash("sha256").update(action.immutableContent).digest("hex") !== action.contentHash) throw new Error("CONTENT_HASH_MISMATCH");
      if (action.actionType === "customer_portal.signin.send") {
        // CW-47: the pilot's real customer link (2348) is the only other pairing; the DB guard admits it only in the pilot.
        const practice = action.adapter === "fake_email" && action.policyVersion === "customer-signin.synthetic.v1";
        if ((!practice && !pilotLink) || !this.customerSigninDigest) throw new Error("CUSTOMER_SIGNIN_DELIVERY_UNAVAILABLE");
        signinLink = customerSigninLink(action.immutableContent, this.customerSigninDigest);
      }
      if (action.adapter === "fake_merchant_order" && process.env.JOBGUARD_ENV !== "synthetic_demo") throw new Error("SYNTHETIC_MODE_REQUIRED");
      // The production settlement guard and schema validation must succeed
      // before a claim commits. The adapter runs only after this transaction.
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK"); throw error;
    } finally { client.release(); }
    const { action: row, attempt, token } = claimed;
    const adapter = this.adapters.get(action.adapter);
    if (!adapter) throw new Error("FAKE_ADAPTER_NOT_REGISTERED");
    this.telemetry.emit("outbox.queue_age", { actionId: id, seconds: Math.max(0, (Date.now() - Date.parse(row.created_at)) / 1000) });
    // An exception leaves an executing claim. Lease expiry moves it to unknown,
    // preventing a second delivery when the first provider result was lost.
    if (!pilotRecipient) captureV2Delivery(action.actionType, action.recipient);
    const result = resultV1.parse(await (signinLink === undefined
      ? adapter.deliver(Object.freeze(action))
      : adapter.deliver(Object.freeze(action), signinLink)));
    const completed = (await this.pool.query<{ completed: boolean }>(
      "SELECT app.complete_worker_action($1::uuid,$2::uuid,$3::text,$4::text,$5::text) AS completed",
      [id, token, result.kind, result.kind === "succeeded" ? result.providerReference : null,
        result.kind === "succeeded" ? null : result.code],
    )).rows[0]?.completed;
    if (!completed) return;
    if (result.kind === "outcome_unknown") this.telemetry.emit("outbox.unknown_outcome", { actionId: id, attempt });
    if (result.kind === "retryable") {
      this.telemetry.emit(attempt >= 5 ? "outbox.failure" : "outbox.retry", { actionId: id, attempt });
    }
  }
}

const reconciliationV1 = z.object({ adapter: z.string(), provider_effect_key: z.string(), revision: z.string() }).strict();
async function inReconciliationScope<T>(pool: Pool, actionId: string, expectedTenant: string | undefined, work: (db: Pool | PoolClient) => Promise<T>) {
  if (expectedTenant === undefined) return work(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!await workerActionMatches(client, actionId, expectedTenant)) throw new Error("NOT_RECONCILABLE");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function reconcileWorkerAction(pool: Pool, id: string, adapter: OutboundAdapter, expectedTenant?: string) {
  z.guid().parse(id);
  const raw = await inReconciliationScope(pool, id, expectedTenant, async db =>
    (await db.query<{ effect: unknown }>("SELECT app.worker_reconciliation($1::uuid) AS effect", [id])).rows[0]?.effect);
  if (raw == null) throw new Error("NOT_RECONCILABLE");
  const effect = reconciliationV1.parse(raw);
  if (effect.adapter !== adapter.name) throw new Error("NOT_RECONCILABLE");
  const result = z.enum(["succeeded", "not_found", "unknown"]).parse(await adapter.reconcile(effect.provider_effect_key));
  if (result !== "unknown") await inReconciliationScope(pool, id, expectedTenant, db =>
    db.query("SELECT app.reconcile_worker_action($1::uuid,$2::text,$3::text,$4::text,$5::text)",
      [id, effect.revision, effect.adapter, effect.provider_effect_key, result]));
  return result;
}
