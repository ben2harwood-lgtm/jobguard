import type { Pool } from "pg";
import { readQuoteSections } from "./quote-repository.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * V2 only: the room each scope item sits in on one quote revision, from its stored layout (V2-SQ-E), keyed by
 * lower-case scope item id. Read-only labels for screens such as tomorrow's check; no layout means no rooms.
 * Row security keeps it to the signed-in firm.
 */
export class QuoteRoomRepository {
  constructor(private readonly pool: Pool) {}

  async roomsOf(context: VerifiedTenantContext, quoteRevisionId: string): Promise<Map<string, string>> {
    const revision = quoteRevisionId.toLowerCase();
    const layouts = await withTenant(this.pool, context, ({ $client: client }) => readQuoteSections(client, context.tenantId, [revision]));
    return new Map((layouts.get(revision) ?? []).flatMap(room => room.scopeItemIds.map(id => [id.toLowerCase(), room.name] as const)));
  }
}
