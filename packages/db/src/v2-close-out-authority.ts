import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { appendAuditBatch } from "./audit.js";
import type { TenantTransaction } from "./tenant-context.js";

/**
 * Q74 V2-G6A (jobguard_v2_local only). V2's close-out runs main's own final-account, proof, lock and Final Check
 * code. The only thing it adds to main's transactions is the signed-in person's own linked credential, as the
 * transaction-local setting `app.v2_practice_credential`, which migration 2222's V2 bodies require (through
 * app.v2_work_plan_editor) where main's require the demo database. Main's commands never set it.
 */
const CREDENTIAL = /^[0-9a-f]{64}$/u;
const TENANT_SETUP = "SELECT set_config('app.tenant_id', $1, true)";

/**
 * A pool whose transactions carry `credential` for 2222, set beside withTenant's own tenant setup (after the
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
 * On jobguard_v2_local, main's final-account lock, lock-bound invoice and Final Check request refuse (42501) unless
 * the transaction carries a live linked credential of this firm held by an owner (app.v2_close_out_owner, 2222),
 * which only V2's close-out sets. On any other database it never
 * refuses and runs nothing but `current_database()`.
 */
export async function assertV2CloseOutOnV2Database(client: Pick<PoolClient, "query">): Promise<void> {
  const v2 = (await client.query<{ v2: boolean }>("SELECT current_database()='jobguard_v2_local' AS v2")).rows[0]?.v2 === true;
  if (!v2) return;
  const allowed = (await client.query<{ ok: boolean }>("SELECT app.v2_close_out_owner() AS ok")).rows[0]?.ok === true;
  if (!allowed) throw Object.assign(new Error("FORBIDDEN"), { code: "42501" });
}

/**
 * Q74-D (jobguard_v2_local only). Main's close-out money rows name the practice tenant's shared member
 * (DEMO_MEMBERSHIP_ID), because main's schema and owner checks need a member of that tenant. On V2 the record of who
 * acted is this audit event, written in the same transaction as the money row: it names the signed-in person's own
 * linked membership (app.v2_work_plan_editor of the transaction's credential), the command, the job and the money
 * row. Exactly once per money row: a replay finds the event already there and adds nothing; a refusal or rollback
 * takes it with the row. Off V2 it runs nothing but `current_database()`. On V2 a money write without the person's
 * credential refuses (42501), so no V2 money row is ever written without its record.
 */
export const V2_CLOSE_OUT_EVENTS = {
  lock: "v2.close_out.lock_recorded",
  final_check: "v2.close_out.final_check_requested",
  invoice: "v2.close_out.invoice_recorded",
  receipt: "v2.close_out.receipt_recorded",
} as const;
export async function recordV2CloseOutActor(db: TenantTransaction, input: {
  event: keyof typeof V2_CLOSE_OUT_EVENTS; tenantId: string; jobId: string; rowId: string; commandId: string | null;
}): Promise<void> {
  const client = db.$client;
  const state = (await client.query<{ v2: boolean; credential: string | null }>(
    "SELECT current_database()='jobguard_v2_local' AS v2, nullif(current_setting('app.v2_practice_credential', true), '') AS credential",
  )).rows[0];
  if (state?.v2 !== true) return;
  const refused = () => Object.assign(new Error("FORBIDDEN"), { code: "42501" });
  if (!state.credential || !CREDENTIAL.test(state.credential)) throw refused();
  const member = (await client.query<{ member: string | null }>("SELECT app.v2_work_plan_editor($1) AS member", [state.credential])).rows[0]?.member;
  if (!member) throw refused();
  const eventType = V2_CLOSE_OUT_EVENTS[input.event];
  const seen = (await client.query(
    "SELECT 1 FROM app.audit_event WHERE tenant_id=$1 AND event_type=$2 AND subject_ref=$3 AND payload->'references'->>'rowId'=$4",
    [input.tenantId, eventType, input.jobId, input.rowId])).rowCount;
  if (seen) return;
  await appendAuditBatch(db, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${member}`, eventType,
    subjectType: "job", subjectRef: input.jobId,
    payload: { references: { membershipId: member, jobId: input.jobId, rowId: input.rowId, ...(input.commandId ? { commandId: input.commandId } : {}) },
      classifications: { action: "financial", environment: "operational" } } }]);
}
