import type { Pool } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

export type PilotFridayLinkState = {
  /** The link's own id: a withdraw names it, so a late retry can't end a newer link. */
  linkId: string; commandId: string; week: string; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled";
};

/** CW-47 Friday update send (V2 pilot only, migration 2364): the builder's read and the one issuing call. */
export class V2PilotFridaySendRepository {
  constructor(private readonly pool: Pool) {}

  /** The newest Friday link on the job (2364's read, bound to the builder's own session). */
  async lastLink(context: VerifiedTenantContext, jobId: string, sessionDigest: string): Promise<PilotFridayLinkState | null> {
    return withTenant(this.pool, context, async db => {
      const row = (await db.$client.query<{ state: { linkId: string; commandId: string; week: string; issuedAt: string; expiresAt: string;
        revoked: boolean; status: string } | null }>("SELECT app.v2_pilot_friday_link_state($1,$2,$3) AS state",
        [context.tenantId, jobId, sessionDigest])).rows[0]?.state;
      if (!row) return null;
      return { linkId: row.linkId, commandId: row.commandId, week: row.week, sentAt: new Date(row.issuedAt).toISOString(),
        expiresAt: new Date(row.expiresAt).toISOString(), withdrawn: row.revoked,
        delivery: row.status === "succeeded" ? "sent" : row.status === "cancelled" ? "cancelled"
          : row.status === "outcome_unknown" || row.status === "dead_letter" ? "not_confirmed" : "sending" };
    });
  }

  /** The sent update the link points at (the builder's own Send row) and the firm's accepted quote reference. */
  async sentUpdate(context: VerifiedTenantContext, jobId: string, commandId: string) {
    return withTenant(this.pool, context, async db => (await db.$client.query<{ week: string; recipient: string }>(
      `SELECT week::text AS week, recipient FROM app.v2_friday_update WHERE tenant_id=$1 AND job_id=$2 AND command_id=$3 AND action='send'`,
      [context.tenantId, jobId, commandId])).rows[0] ?? null);
  }

  /**
   * Migration 2364's issuer: one live link per sent update, 30 days, bound to the issuing builder. Outside review BA13:
   * only to the address the builder confirmed; one link per send id (the first send's id is the update's command id), and
   * an update whose link ended gets a new one only by a new send id naming that ended link.
   */
  async issueLink(context: VerifiedTenantContext, input: { jobId: string; customerId: string; sessionDigest: string; linkDigest: string;
    reference: string; issuerCredential: string; commandId: string; expectedRecipient: string; sendId: string; replacesLinkId: string | null }) {
    return withTenant(this.pool, context, async db => {
      await db.$client.query("SELECT set_config('app.v2_link_issuer_credential',$1,true)", [input.issuerCredential]);
      const outboxId = (await db.$client.query<{ id: string }>("SELECT app.v2_pilot_issue_friday_link($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS id",
        [context.tenantId, input.jobId, input.customerId, input.sessionDigest, input.linkDigest, input.reference, input.commandId,
          input.expectedRecipient, input.sendId, input.replacesLinkId])).rows[0]!.id;
      return { outboxId };
    }).catch(error => {
      // Requests with one send id queue on 2364's per-firm send lock, so this is only a backstop: the firm's unique send id
      // refused a second link and nothing was kept or sent.
      if ((error as { code?: string })?.code === "23505"
        && (error as { constraint?: string }).constraint === "v2_pilot_friday_link_firm_send") throw new Error("COMMAND_CONFLICT");
      throw error;
    });
  }
}
