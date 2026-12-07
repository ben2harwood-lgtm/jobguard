import type { Pool, PoolClient } from "pg";

/**
 * Q74 V2-G6A (jobguard_v2_local only). V2's close-out runs main's own final-account, proof, lock and Final Check
 * code. The only thing it adds to main's transactions is the signed-in person's own linked credential, as the
 * transaction-local setting `app.v2_practice_credential`, which migration 2201's V2 bodies require (through
 * app.v2_work_plan_editor) where main's require the demo database. Main's commands never set it.
 */
const CREDENTIAL = /^[0-9a-f]{64}$/u;
const TENANT_SETUP = "SELECT set_config('app.tenant_id', $1, true)";

/**
 * A pool whose transactions carry `credential` for 2201, set beside withTenant's own tenant setup (after the
 * request binding). On any database but jobguard_v2_local the setting is empty, so it changes nothing there.
 */
export function v2CloseOutPool(pool: Pool, credential: string): Pool {
  if (!CREDENTIAL.test(credential)) throw Object.assign(new Error("FORBIDDEN"), { code: "42501" });
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(connection, property) {
            if (property === "query") return async (sql: unknown, values?: unknown[]) => {
              if (sql === TENANT_SETUP) await connection.query(
                "SELECT set_config('app.v2_practice_credential', CASE WHEN current_database()='jobguard_v2_local' THEN $1 ELSE '' END, true)",
                [credential]);
              return connection.query(sql as string, values);
            };
            const value = Reflect.get(connection, property);
            return typeof value === "function" ? value.bind(connection) : value;
          },
        });
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * On jobguard_v2_local, main's final-account lock and lock-bound invoice refuse (42501) unless the transaction
 * carries a live linked credential of this firm, which only V2's close-out sets. On any other database it never
 * refuses and runs nothing but `current_database()`.
 */
export async function assertV2CloseOutOnV2Database(client: Pick<PoolClient, "query">): Promise<void> {
  const v2 = (await client.query<{ v2: boolean }>("SELECT current_database()='jobguard_v2_local' AS v2")).rows[0]?.v2 === true;
  if (!v2) return;
  const allowed = (await client.query<{ ok: boolean }>(
    "SELECT app.v2_work_plan_editor(nullif(current_setting('app.v2_practice_credential',true),'')) IS NOT NULL AS ok")).rows[0]?.ok === true;
  if (!allowed) throw Object.assign(new Error("FORBIDDEN"), { code: "42501" });
}
