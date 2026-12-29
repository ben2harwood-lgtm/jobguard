import type { Pool } from "pg";
import { firmProfileIssuer } from "./firm-profile-repository.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/** The job's saved customer: the only person a pilot quote link can go to (CW-47). Read on the server, never from the page. */
export type PilotSavedCustomer = { customerId: string; name: string; email: string | null };
export type PilotQuoteLinkState = {
  /** The link's own id: a withdraw names it, so a late retry can't end a newer link. */
  linkId: string; documentId: string; reference: string; documentVersion: number; sentAt: string; expiresAt: string;
  withdrawn: boolean; delivery: "sending" | "sent" | "not_confirmed" | "cancelled";
  /** The saved quote version and address this link was sent for: once it has ended, the panel offers a new link for that
   * version and address only (a corrected address is a first send of its own). */
  quoteRevision: number | null; recipient: string | null;
};

/** CW-47 (V2 pilot only): the reads and the one issuing call behind the builder's "Send quote" tap. */
export class V2PilotQuoteSendRepository {
  constructor(private readonly pool: Pool) {}

  /** The job's current saved customer and the firm that sends. Both come from saved records only. */
  async sendDetails(context: VerifiedTenantContext, jobId: string) {
    return withTenant(this.pool, context, async db => {
      const customer = (await db.$client.query<{ customer_id: string; name: string | null; email: string | null }>(
        `SELECT b.customer_id, r.payload->>'name' AS name, nullif(lower(btrim(r.payload->>'email')),'') AS email
           FROM app.job_party_current c
           JOIN app.job_party_binding b ON (b.tenant_id,b.job_id,b.id)=(c.tenant_id,c.job_id,c.binding_id)
           JOIN app.customer_revision r ON (r.tenant_id,r.id)=(b.tenant_id,b.customer_revision_id)
          WHERE c.tenant_id=$1 AND c.job_id=$2`, [context.tenantId, jobId])).rows[0];
      const issuer = await firmProfileIssuer(db, jobId);
      const quote = (await db.$client.query<{ revision: number; total_pence: string }>(
        `SELECT qr.revision, qr.total_pence FROM app.quote_draft qd JOIN app.quote_revision qr ON (qr.tenant_id,qr.id)=(qd.tenant_id,qd.current_revision_id)
          WHERE qd.tenant_id=$1 AND qr.job_id=$2 ORDER BY qr.revision DESC LIMIT 1`, [context.tenantId, jobId])).rows[0];
      return {
        /** The saved quote version a send would carry (outside review P1: the panel shows it and the send names it). */
        quoteRevision: quote ? Number(quote.revision) : null, quoteTotalPence: quote ? Number(quote.total_pence) : null,
        customer: customer ? { customerId: customer.customer_id, name: customer.name?.trim() || "", email: customer.email } satisfies PilotSavedCustomer : null,
        firm: { name: issuer.name, email: issuer.email },
      };
    });
  }

  /** The newest pilot link on the job (2348's read, bound to the builder's own session) and what happened to its email. */
  async lastLink(context: VerifiedTenantContext, jobId: string, sessionDigest: string): Promise<PilotQuoteLinkState | null> {
    return withTenant(this.pool, context, async db => {
      const row = (await db.$client.query<{ state: { linkId: string; documentId: string; reference: string; documentVersion: number; issuedAt: string;
        expiresAt: string; revoked: boolean; status: string } | null }>(
        "SELECT app.v2_pilot_quote_link_state($1,$2,$3) AS state", [context.tenantId, jobId, sessionDigest])).rows[0]?.state;
      if (!row) return null;
      const delivery = row.status === "succeeded" ? "sent" : row.status === "cancelled" ? "cancelled"
        : row.status === "outcome_unknown" || row.status === "dead_letter" ? "not_confirmed" : "sending";
      const sentFor = (await db.$client.query<{ revision: number; recipient: string | null }>(
        `SELECT qr.revision, lower(d.customer->>'email') AS recipient FROM app.quote_document_version d
           JOIN app.quote_revision qr ON (qr.tenant_id,qr.id)=(d.tenant_id,d.quote_revision_id)
          WHERE d.tenant_id=$1 AND d.job_id=$2 AND d.id=$3`, [context.tenantId, jobId, row.documentId])).rows[0];
      return { linkId: row.linkId, documentId: row.documentId, reference: row.reference, documentVersion: row.documentVersion,
        sentAt: new Date(row.issuedAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(), withdrawn: row.revoked, delivery,
        quoteRevision: sentFor ? Number(sentFor.revision) : null, recipient: sentFor?.recipient ?? null };
    });
  }

  /**
   * Migration 2391's issuer (2348's checks inside): one live link per quote version, 30 days, bound to the issuing builder
   * (issuerCredential is the digest of the builder's own practice session, as 2103 checks). One command issues at most one
   * link; a version already sent is sent again only by a command naming the ended link it replaces. Returns the one
   * outbox action to deliver.
   */
  async issueLink(context: VerifiedTenantContext, input: { jobId: string; customerId: string; sessionDigest: string;
    linkDigest: string; reference: string; issuerCredential: string; commandId: string; replacesLinkId: string | null }) {
    return withTenant(this.pool, context, async db => {
      await db.$client.query("SELECT set_config('app.v2_link_issuer_credential',$1,true)", [input.issuerCredential]);
      const outboxId = (await db.$client.query<{ id: string }>("SELECT app.v2_pilot_issue_customer_link($1,$2,$3,$4,$5,$6,$7,$8) AS id",
        [context.tenantId, input.jobId, input.customerId, input.sessionDigest, input.linkDigest, input.reference, input.commandId,
          input.replacesLinkId])).rows[0]!.id;
      return { outboxId };
    }).catch(error => {
      // Two requests with one command racing past the first check: the second meets the unique command and sent nothing.
      // (Identical requests wait on 2348's job lock and answer "already sent" there; this is only a mismatched reuse.)
      if ((error as { code?: string })?.code === "23505"
        && (error as { constraint?: string }).constraint === "v2_pilot_link_command_tenant_id_job_id_command_id_key") throw new Error("COMMAND_CONFLICT");
      throw error;
    });
  }

  /**
   * Withdraws ONE link, the one the Send screen showed (2348's routine), never every live link on the job: a withdraw
   * retried after a lost answer answers "already_ended" and can't end a newer link. The customer then sees "ask your
   * builder for a new link".
   */
  async withdraw(context: VerifiedTenantContext, jobId: string, sessionDigest: string, linkId: string): Promise<"withdrawn" | "already_ended"> {
    return withTenant(this.pool, context, async db => {
      const answer = (await db.$client.query<{ r: string }>("SELECT app.v2_pilot_withdraw_customer_link($1,$2,$3,$4) AS r",
        [context.tenantId, jobId, sessionDigest, linkId])).rows[0]?.r;
      if (answer !== "withdrawn" && answer !== "already_ended") throw new Error("PILOT_WITHDRAW_UNCONFIRMED");
      return answer;
    });
  }
}
