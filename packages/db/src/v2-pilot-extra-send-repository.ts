import type { Pool } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/** One priced extra as the builder's Send button sees it (its current revision). */
export type PilotSendableExtra = {
  id: string; revisionId: string; revision: number; hash: string; description: string; pence: number;
  state: "priced" | "approved" | "draft" | "rejected" | string;
};
export type PilotExtraLinkState = {
  /** The link's own id: a withdraw names it, so a late retry can't end a newer link. */
  linkId: string; extraId: string; revision: number; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled"; agreedAt: string | null;
};

/** CW-47 extras send (V2 pilot only, migration 2365): the reads and the one issuing call behind "Send to customer". */
export class V2PilotExtraSendRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * The extra at its current revision, and whether the job's accepted quote charged VAT (the same place the
   * customer's quote reads it: the accepted document's own tax, and CW-11c's "no VAT" mark when it lands).
   */
  async extra(context: VerifiedTenantContext, jobId: string, extraId: string) {
    return withTenant(this.pool, context, async db => {
      const row = (await db.$client.query<{ id: string; revision_id: string; revision: number; hash: string; description: string; pence: string; state: string;
        doc: string | null; no_vat: string | null; reference: string | null }>(
        `SELECT v.id, r.id AS revision_id, r.revision, r.content_hash AS hash, r.description, r.signed_delta_pence::text AS pence, v.state,
                d.id AS doc, d.snapshot->>'noVat' AS no_vat, d.reference
           FROM app.variation v
           JOIN app.variation_revision r ON (r.tenant_id,r.job_id,r.variation_id,r.id)=(v.tenant_id,v.job_id,v.id,v.current_revision_id)
           JOIN app.job j ON (j.tenant_id,j.id)=(v.tenant_id,v.job_id)
           LEFT JOIN app.quote_document_version d ON (d.tenant_id,d.job_id,d.id)=(j.tenant_id,j.id,j.accepted_quote_version_id)
          WHERE v.tenant_id=$1 AND v.job_id=$2 AND v.id=$3`, [context.tenantId, jobId, extraId])).rows[0];
      if (!row) return null;
      return {
        extra: { id: row.id, revisionId: row.revision_id, revision: row.revision, hash: row.hash, description: row.description, pence: Number(row.pence), state: row.state } satisfies PilotSendableExtra,
        // Outside review P1: VAT follows the accepted quote's explicit "no VAT" mark (CW-11c), never its tax amount,
        // as 2365's app.v2_pilot_extra_vat does when the link is sent. Null without an accepted quote (nothing to send).
        vatCharged: row.doc === null ? null : row.no_vat !== "true",
        /** The accepted quote's reference; null before a quote is accepted (no extra can be sent then). */
        reference: row.reference,
      };
    });
  }

  /** The newest pilot link for each extra on the job (2365's read, bound to the builder's own session). */
  async links(context: VerifiedTenantContext, jobId: string, sessionDigest: string): Promise<PilotExtraLinkState[]> {
    return withTenant(this.pool, context, async db => {
      const rows = (await db.$client.query<{ state: { linkId: string; extraId: string; revision: number; issuedAt: string; expiresAt: string;
        revoked: boolean; status: string; agreedAt: string | null }[] }>(
        "SELECT app.v2_pilot_extra_link_state($1,$2,$3) AS state", [context.tenantId, jobId, sessionDigest])).rows[0]?.state ?? [];
      return rows.map(row => ({ linkId: row.linkId, extraId: row.extraId, revision: row.revision,
        sentAt: new Date(row.issuedAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(), withdrawn: row.revoked,
        delivery: row.status === "succeeded" ? "sent" : row.status === "cancelled" ? "cancelled"
          : row.status === "outcome_unknown" || row.status === "dead_letter" ? "not_confirmed" : "sending",
        agreedAt: row.agreedAt ? new Date(row.agreedAt).toISOString() : null }));
    });
  }

  /**
   * Migration 2365's issuer: one live link per extra revision, 30 days, bound to the issuing builder (issuerCredential
   * is the digest of the builder's own practice session, as 2103 checks). Returns the one outbox action to deliver.
   */
  async issueLink(context: VerifiedTenantContext, input: { jobId: string; customerId: string; sessionDigest: string; linkDigest: string;
    reference: string; issuerCredential: string; extraId: string; revision: number; expectedTotalPence: number; expectedRecipient: string;
    /** Outside review BA12-2: the builder's one command (at most one link), and the ended link a "Send a new link" replaces. */
    commandId: string; replacesLinkId: string | null }) {
    return withTenant(this.pool, context, async db => {
      await db.$client.query("SELECT set_config('app.v2_link_issuer_credential',$1,true)", [input.issuerCredential]);
      const outboxId = (await db.$client.query<{ id: string }>("SELECT app.v2_pilot_issue_extra_link($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS id",
        [context.tenantId, input.jobId, input.customerId, input.sessionDigest, input.linkDigest, input.reference, input.extraId, input.revision, input.expectedTotalPence,
         input.expectedRecipient, input.commandId, input.replacesLinkId])).rows[0]!.id;
      return { outboxId };
    }).catch(error => {
      // Requests with one command id queue on 2365's per-firm command lock, so this is only a backstop: the firm's unique
      // command id refused a second link and nothing was kept or sent.
      if ((error as { code?: string })?.code === "23505"
        && (error as { constraint?: string }).constraint === "v2_pilot_extra_link_firm_command") throw new Error("COMMAND_CONFLICT");
      throw error;
    });
  }
}
