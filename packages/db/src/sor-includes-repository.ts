import type { AuthenticatedMembership } from "./tenant-context.js";
import { requireContractorRequestContext } from "./contractor-repository.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { WorkOrderError, sorItemIncludesV1, sorVersionAuditPayloadV2, sorVersionImportV2, sorVersionResultV2, type SorItemIncludes, type SorVersionImportV2 } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { assertContractorGate, canonicalJson, sha256Hex, workOrderFailure } from "./work-order-repository.js";
import { withTenant, type TenantTransaction } from "./tenant-context.js";

/**
 * CC-I1: one rate item's includes text, read inside the caller's tenant transaction and keyed by rate-list version and code, so the text
 * shown is only ever that version's (a later or earlier version of the same code has its own, or none). Null when the item has none:
 * every v1 item and every item imported before 0785. An unknown version or code is NOT_FOUND. The caller owns the read authority.
 */
export async function readSorItemIncludes(db: TenantTransaction, versionId: string, code: string): Promise<SorItemIncludes> {
  const query = sorItemIncludesV1.pick({ sorVersionId: true, code: true }).safeParse({ sorVersionId: versionId, code });
  if (!query.success) throw new WorkOrderError("NOT_FOUND");
  const row = (await db.$client.query<{ includes_text: string | null }>(
    "SELECT n.includes_text FROM app.sor_item i LEFT JOIN app.sor_item_includes n ON(n.tenant_id,n.version_id,n.code)=(i.tenant_id,i.version_id,i.code) WHERE i.tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid AND i.version_id=$1 AND i.code=$2",
    [query.data.sorVersionId, query.data.code])).rows[0];
  if (!row) throw new WorkOrderError("NOT_FOUND");
  return sorItemIncludesV1.parse({ version: "sor-item-includes.v1", environment: "synthetic_demo", realExternalActions: 0, sorVersionId: query.data.sorVersionId, code: query.data.code, includes: row.includes_text });
}
/** Hash of a v2 command's includes texts, per code (null where an item has none). The audit payload carries this, never the text. */
export function sorIncludesHash(items: SorVersionImportV2["items"]): string {
  return sha256Hex(canonicalJson([...items].sort((a, b) => a.code.localeCompare(b.code)).map(item => ({ code: item.code, includes: item.includes === undefined ? null : sha256Hex(item.includes) }))));
}

/**
 * sor-version-import.v2 (CC-I1): v1 (SorRepository, unchanged) plus an optional per-item includes text. Same authority (contract.manage),
 * tenant lock, replay and conflict rules; the version commits only with its audit event, whose payload carries hashes, never the text.
 */
export class SorIncludesRepository {
  constructor(private readonly pool: Pool) {}
  async importVersion(principal: AuthenticatedMembership, raw: unknown) {
    const parsed = sorVersionImportV2.safeParse(raw);
    if (!parsed.success) throw new WorkOrderError("INVALID_COMMAND");
    const command = parsed.data;
    const sorted = [...command.items].sort((a, b) => a.code.localeCompare(b.code));
    const contentHash = sha256Hex(canonicalJson({ reference: command.reference, effectiveFrom: command.effectiveFrom, items: sorted }));
    const includesHash = sorIncludesHash(command.items);
    const requestHash = sha256Hex(canonicalJson(command));
    try {
      return await withTenant(this.pool, requireContractorRequestContext(principal), async db => {
        await db.$client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,54))", [principal.tenantId]);
        await assertContractorGate(db, principal, "sor");
        const row = (await db.$client.query<{ result: { versionId: string; scheduleId: string; itemCount: number; includesCount: number; effectiveFrom: string; replayed: boolean } }>("SELECT app.import_sor_version_v2($1,$2::jsonb) result", [principal.membershipId, JSON.stringify({
          version: "sor-version-record.v2", environment: "synthetic_demo", commandId: command.commandId, versionId: randomUUID(), scheduleId: command.scheduleId, scheduleReference: command.reference, reference: command.reference, effectiveFrom: command.effectiveFrom,
          contentHash, requestHash, items: command.items.map(item => ({ code: item.code, description: item.description, unit: item.unit, ratePence: item.rate.pence, standardMinutes: item.standardMinutes ?? null, includes: item.includes ?? null })),
        })])).rows[0]!;
        const result = row.result;
        if (!result.replayed) {
          // Same event type and deferred audit binding as v1; the payload adds the includes hash and never the text (§3).
          await appendAuditBatch(db, [{ id: result.versionId, version: "audit.v1", actorRef: `membership:${principal.membershipId}`, eventType: "contractor.sor_version.imported", subjectType: "sor-version", subjectRef: result.versionId,
            payload: sorVersionAuditPayloadV2.parse({ references: { commandId: command.commandId, versionId: result.versionId, scheduleId: result.scheduleId, environment: "synthetic_demo", importVersion: "sor-version-import.v2" }, hashes: { document: contentHash, includes: includesHash }, classifications: { action: "operational" } }) }]);
        }
        return sorVersionResultV2.parse({ version: "sor-version-result.v2", environment: "synthetic_demo", ...result, effectiveFrom: String(result.effectiveFrom).slice(0, 10), realExternalActions: 0 });
      });
    } catch (error) { throw workOrderFailure(error); }
  }
  /** One rate item's includes text for one rate-list version, under the same read grant as SorRepository.list (contract.read; never client_approver). */
  async itemIncludes(principal: AuthenticatedMembership, versionId: string, code: string) {
    try {
      return await withTenant(this.pool, requireContractorRequestContext(principal), async db => {
        await assertContractorGate(db, principal, "retained_member");
        const member = (await db.$client.query<{ role: string }>("SELECT role FROM app.membership WHERE tenant_id=$1 AND id=$2", [principal.tenantId, principal.membershipId])).rows[0];
        if (!member || member.role === "client_approver") throw new WorkOrderError("NOT_FOUND");
        const allowed = (await db.$client.query<{ allowed: boolean }>("SELECT app.contractor_allowed($1,'contract.read',nullif(current_setting('app.tenant_id',true),'')::uuid) OR EXISTS(SELECT 1 FROM app.client_organisation c WHERE app.contractor_allowed($1,'contract.read',c.id)) allowed", [principal.membershipId])).rows[0]!.allowed;
        if (!allowed) throw new WorkOrderError("NOT_FOUND");
        return await readSorItemIncludes(db, versionId, code);
      });
    } catch (error) { throw workOrderFailure(error); }
  }
}
