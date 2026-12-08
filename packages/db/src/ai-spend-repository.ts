import type { Pool } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * Q131 SQ-XCHK: the shared daily AI spend counter (V2 migration 2214). Each call is its own short
 * transaction, so no model call ever runs inside one. Amounts are micro-US-dollars.
 */
export class AiSpendLedger {
  constructor(private readonly pool: Pool, private readonly context: VerifiedTenantContext) {}

  /** Books the worst case; returns the booking's UTC day, or null when the cap has no room. */
  async reserve(worstMicro: number, capMicro: number): Promise<string | null> {
    return withTenant(this.pool, this.context, async db => {
      const r = await db.$client.query<{ d: string | null }>(
        "SELECT app.v2_ai_spend_reserve($1, 'spoken_quote_money_cross_check', $2, $3)::text d",
        [this.context.tenantId, worstMicro, capMicro]);
      return r.rows[0]?.d ?? null;
    });
  }

  /** Replaces the booking made on that day with the real cost. */
  async settle(day: string, worstMicro: number, actualMicro: number): Promise<void> {
    await withTenant(this.pool, this.context, async db => {
      await db.$client.query("SELECT app.v2_ai_spend_settle($1, 'spoken_quote_money_cross_check', $2::date, $3, $4)",
        [this.context.tenantId, day, worstMicro, actualMicro]);
    });
  }
}
