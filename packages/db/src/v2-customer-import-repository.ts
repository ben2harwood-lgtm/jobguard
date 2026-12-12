import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { customerImportCommandV1, customerImportRowKey, normaliseImportEmail, previewCustomerList, sameCustomers, siteMatchKey, type CustomerImportCommand,
  type CustomerListDefaults, type CustomerListPreview, type KnownCustomer } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

export class CustomerImportError extends Error {
  constructor(readonly code: "CUSTOMER_IMPORT_INVALID" | "CUSTOMER_IMPORT_EDITOR_REQUIRED" | "CUSTOMER_IMPORT_DUPLICATE"
    | "CUSTOMER_IMPORT_SAME_CUSTOMER") {
    super(code);
  }
}
export type CustomerImportResult = { added: { customerId: string; siteId: string | null }[]; alreadyImported: number };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
/** A uuid made from a digest, so a row has the same ids every time it is sent. */
function derivedId(...parts: string[]): string {
  const hex = sha(parts.join("\u0000"));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Q151 / V2-DF-6a: the signed-in firm's customers brought in from a pasted list. Builder or owner only. The preview
 * is read here, against the firm's own customers, so "same customer?" and "already imported" are the server's answer.
 * No list text is kept: only the customers and places the builder confirmed, as ordinary customer and site records.
 */
export class CustomerImportRepository {
  constructor(private readonly pool: Pool) {}

  async preview(context: VerifiedTenantContext, sessionId: string, text: string, defaults: CustomerListDefaults): Promise<CustomerListPreview> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      const known = await this.known(client, context.tenantId);
      const imported = await this.importedKeys(client);
      return previewCustomerList(text, defaults, { known, imported: key => imported.has(sha(key)), practiceOnly: true });
    });
  }

  async confirm(context: VerifiedTenantContext, sessionId: string, input: CustomerImportCommand): Promise<CustomerImportResult> {
    const parsed = customerImportCommandV1.safeParse(input);
    if (!parsed.success) throw new CustomerImportError("CUSTOMER_IMPORT_INVALID");
    const { importId } = parsed.data;
    // The email's domain is kept in lower case, the way the preview reads it, so the job form takes it unchanged.
    const rows = parsed.data.rows.map(row => row.customer.email
      ? { ...row, customer: { ...row.customer, email: normaliseImportEmail(row.customer.email) } } : row);
    // The practice rule the job form keeps: made-up mailboxes only.
    if (rows.some(row => row.customer.email && !row.customer.email.toLowerCase().endsWith(".invalid"))) {
      throw new CustomerImportError("CUSTOMER_IMPORT_INVALID");
    }
    const keyed = rows.map(row => ({ ...row, rowKey: sha(customerImportRowKey(row)) }));
    if (new Set(keyed.map(row => row.rowKey)).size !== keyed.length) throw new CustomerImportError("CUSTOMER_IMPORT_DUPLICATE");
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const actor = await this.editor(client, sessionId);
      const firm = (await client.query<{ firm: string }>("SELECT app.current_firm_profile_key() AS firm")).rows[0]!.firm;
      // One import at a time per firm, so the "already imported" and "same customer?" checks hold until it commits.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_customer_import:' || $1))", [firm]);
      const imported = await this.importedKeys(client);
      const fresh = keyed.filter(row => !imported.has(row.rowKey));
      // Checked again here, whatever the screen showed: a possible match is never added without the builder's "new customer".
      const known = await this.known(client, context.tenantId);
      if (fresh.some(row => !row.newCustomer && sameCustomers(row, known).length)) throw new CustomerImportError("CUSTOMER_IMPORT_SAME_CUSTOMER");

      const added: CustomerImportResult["added"] = [];
      for (const row of fresh) {
        const id = (kind: string) => derivedId("v2-customer-import", kind, firm, row.rowKey);
        const customerId = id("customer"), siteId = row.site ? id("site") : null;
        await client.query("INSERT INTO app.customer (tenant_id, id) VALUES ($1, $2)", [context.tenantId, customerId]);
        await client.query("INSERT INTO app.customer_revision (tenant_id, id, customer_id, revision, payload) VALUES ($1, $2, $3, 1, $4)",
          [context.tenantId, id("customer_revision"), customerId, JSON.stringify(row.customer)]);
        if (row.site && siteId) {
          await client.query("INSERT INTO app.site (tenant_id, id) VALUES ($1, $2)", [context.tenantId, siteId]);
          await client.query("INSERT INTO app.site_revision (tenant_id, id, site_id, revision, payload, match_key) VALUES ($1, $2, $3, 1, $4, $5)",
            [context.tenantId, id("site_revision"), siteId, JSON.stringify(row.site), siteMatchKey(row.site)]);
        }
        await client.query(`INSERT INTO app.v2_imported_party (tenant_id, firm_key, row_key, customer_id, site_id, import_id, actor_membership_id)
          VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6)`, [context.tenantId, row.rowKey, customerId, siteId, importId, actor]);
        added.push({ customerId, siteId });
      }
      if (added.length) {
        await appendAuditBatch(database, added.map(({ customerId, siteId }) => ({ id: randomUUID(), version: "audit.v1" as const,
          actorRef: `membership:${actor}`, eventType: "v2.customer_import.recorded", subjectType: "imported_party", subjectRef: customerId,
          // Names and contact details stay out of the audit payload: the ids are enough to find them. The import id is the
          // client's, so only its digest is kept: a caller-chosen uuid in the references could name another record (such as
          // a job) and move the event to it.
          payload: { references: { customerId, ...(siteId ? { siteId } : {}) }, hashes: { importId: sha(importId) },
            classifications: { action: "operational" as const } } })));
      }
      return { added, alreadyImported: keyed.length - fresh.length };
    });
  }

  /** The firm's owner, or a refusal: crew, customers and signed-out callers never reach the firm's customers. */
  private async editor(client: PoolClient, sessionId: string): Promise<string> {
    const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [sha(sessionId)]);
    if (!editor?.id) throw new CustomerImportError("CUSTOMER_IMPORT_EDITOR_REQUIRED");
    return editor.id;
  }

  private async importedKeys(client: PoolClient): Promise<Set<string>> {
    return new Set((await client.query<{ key: string }>("SELECT row_key AS key FROM app.v2_imported_party")).rows.map(row => row.key));
  }

  /**
   * The firm's customers now, each with the places saved with them: on its own jobs' current parties, or imported with
   * it. Row security (2106's party rule, 2284's import arm) already limits every read to this firm.
   */
  private async known(client: PoolClient, tenantId: string): Promise<KnownCustomer[]> {
    const customers = (await client.query<{ id: string; name: string }>(`
      SELECT DISTINCT ON (customer_id) customer_id AS id, payload->>'name' AS name FROM app.customer_revision
      WHERE tenant_id = $1 ORDER BY customer_id, revision DESC`, [tenantId])).rows;
    const places = (await client.query<{ customerId: string; postcode: string; addressLine: string }>(`
      WITH pair AS (
        SELECT b.customer_id, b.site_id FROM app.job_party_current x
          JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (x.tenant_id, x.job_id, x.binding_id)
          JOIN app.job j ON (j.tenant_id, j.id) = (x.tenant_id, x.job_id)
        WHERE x.tenant_id = $1
        UNION SELECT i.customer_id, i.site_id FROM app.v2_imported_party i WHERE i.tenant_id = $1 AND i.site_id IS NOT NULL)
      SELECT pair.customer_id AS "customerId", s.payload->>'postcode' AS postcode, s.payload->'addressLines'->>0 AS "addressLine"
      FROM pair JOIN LATERAL (SELECT payload FROM app.site_revision r WHERE r.tenant_id = $1 AND r.site_id = pair.site_id
        ORDER BY revision DESC LIMIT 1) s ON true`, [tenantId])).rows;
    return customers.map(customer => ({ ...customer,
      places: places.filter(place => place.customerId === customer.id).map(({ postcode, addressLine }) => ({ postcode, addressLine })) }));
  }
}
