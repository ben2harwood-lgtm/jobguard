import { RequestBindingRefusedError } from "./request-binding-error.js";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import * as schema from "./schema.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
declare const verifiedTenantContextBrand: unique symbol;
declare const authenticatedMembershipBrand: unique symbol;
const genuineTenantContexts = new WeakSet<object>();
// Credentials are deliberately absent from the public context and JSON/log output.
interface SessionReference {
  readonly kind: "real" | "practice" | "contractor_practice";
  readonly credential: string;
}
const sessionReferences = new WeakMap<object, SessionReference & { readonly membershipId: string }>();
function validSessionReference(session: SessionReference): boolean {
  return !!session && typeof session.credential === "string" &&
    (session.kind === "contractor_practice" ? UUID.test(session.credential) :
      (session.kind === "real" || session.kind === "practice") && /^[0-9a-f]{64}$/u.test(session.credential));
}

/** Proof created only after authentication and an active membership lookup. */
export interface AuthenticatedMembership {
  readonly identityUserId: string;
  readonly tenantId: string;
  readonly membershipId: string;
  readonly [authenticatedMembershipBrand]: true;
}

/**
 * An authentication/membership bridge creates this frozen, identity-stamped value.
 * Queued system work uses the explicitly scoped constructor below.
 */
export interface VerifiedTenantContext {
  readonly tenantId: string;
  readonly [verifiedTenantContextBrand]: true;
}

/** M0-6 trust-boundary constructor; never accepts a tenant id on its own. */
export function verifiedTenantContextFromMembership(
  membership: AuthenticatedMembership,
  session?: SessionReference,
): VerifiedTenantContext {
  if (
    !membership ||
    !UUID.test(membership.identityUserId) ||
    !UUID.test(membership.membershipId) ||
    !UUID.test(membership.tenantId)
  ) {
    throw new InvalidTenantContextError();
  }
  if (session !== undefined && !validSessionReference(session)) throw new InvalidTenantContextError();
  const context = Object.freeze({ tenantId: membership.tenantId }) as VerifiedTenantContext;
  genuineTenantContexts.add(context);
  if (session !== undefined) sessionReferences.set(context, Object.freeze({ kind: session.kind, credential: session.credential, membershipId: membership.membershipId }));
  return context;
}

/**
 * PILOT-SCHEDULE-CARD (Codex BQ5-P1): whether this context came from a linked practice session that the pilot admits
 * (2343/2347's own answer). A repository opened to the pilot asks this itself, after the pilot database marker, so a
 * context made outside the pilot or on another database can't reach it.
 * Codex IC20-P1: the credential goes only to a real database pool or client, as with bindIssuedCredential's refusal
 * helpers. A caller can't hand in an object of its own that only looks like one to read the credential.
 */
export async function isPilotLinkedPracticeContext(pool: Pool | PoolClient, context: VerifiedTenantContext): Promise<boolean> {
  const session = sessionReferences.get(context);
  if (session?.kind !== "practice") return false;
  const { rows: [row] } = await pool.query<{ linked: boolean | null }>(
    "SELECT app.is_linked_practice_session($1) AND app.v2_pilot_linked_credential_allowed($1) AS linked", [session.credential]);
  return row?.linked === true;
}

/**
 * The only non-membership constructor, for the worker's already-queued system jobs.
 * Executor SQL still re-checks authorization, approved decision and active membership
 * rows; this context grants no additional authority to queued work.
 */
export function verifiedTenantContextForQueuedJob(tenantId: string): VerifiedTenantContext {
  if (typeof tenantId !== "string" || !UUID.test(tenantId)) {
    throw new InvalidTenantContextError();
  }
  const context = Object.freeze({ tenantId }) as VerifiedTenantContext;
  genuineTenantContexts.add(context);
  return context;
}

export class InvalidTenantContextError extends Error {
  readonly code = "INVALID_TENANT_CONTEXT";

  constructor() {
    super("A verified tenant context with a valid UUID is required");
    this.name = "InvalidTenantContextError";
  }
}

export type TenantTransaction = NodePgDatabase<typeof schema> & { $client: PoolClient };

/** Exact retained compatibility boundaries; no caller-controlled mode is accepted. */
type DeferredBinding = "identity-sso" | "identity-oidc" | "identity-sso-required" | "shadow-persist"
  | "practice-switch-off" | "contractor-session-revoke" | "commercial-integrity-read" | "commercial-integrity-read-family"
  | "evidence-pack-approval" | "audit-export-refusal";
type LateBinding = { complete: boolean };
// Routing hint only: SQL still validates the binding, including expiry and tenant.
const requestTransactions = new WeakSet<TenantTransaction>();
export function isRequestTransaction(database: TenantTransaction): boolean {
  return requestTransactions.has(database);
}
const lateBindings = new WeakMap<TenantTransaction, WeakMap<VerifiedTenantContext, LateBinding>>();

async function bindRequest(client: PoolClient, context: VerifiedTenantContext, practiceRead = false): Promise<void> {
  const session = sessionReferences.get(context);
  if (!session) return;
  try {
    await client.query("SELECT app.bind_request($1, $2, $3)",
      [practiceRead && session.kind === "practice" ? "practice_read" : session.kind, session.credential, context.tenantId]);
    if (practiceRead) await client.query("SET TRANSACTION READ ONLY");
    const bound = (await client.query<{ actor: string; tenant: string }>(
      "SELECT app.current_actor() actor, app.current_tenant() tenant",
    )).rows[0];
    if (!bound || bound.actor !== session.membershipId || bound.tenant !== context.tenantId) throw new RequestBindingRefusedError(session.kind);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") throw new RequestBindingRefusedError(session.kind);
    throw error;
  }
}

/**
 * A caller-managed transaction that issues its own credential (contractor practice start)
 * binds it through the same check as withTenant before any guarded read or audit.
 */
export async function bindIssuedCredential(client: PoolClient, context: VerifiedTenantContext): Promise<void> {
  // Only the stamped constructor records a session reference, so this needs no second stamp-list read.
  if (!sessionReferences.has(context)) throw new InvalidTenantContextError();
  await bindRequest(client, context);
}

export namespace bindIssuedCredential {
  /** The exact SQL writer rechecks the original credential for this one audit event. */
  export async function recordVisitRefusal(client: PoolClient, context: VerifiedTenantContext,
    actor: AuthenticatedMembership, event: { id: string; commandId: string; commandType: string; reason: string; jobId: string },
  ): Promise<void> {
    const session = sessionReferences.get(context);
    if (!session || session.membershipId !== actor.membershipId) return;
    await client.query("SELECT app.lp11_record_visit_refusal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [context.tenantId, event.id, event.commandId, actor.membershipId, actor.identityUserId,
        event.commandType, event.reason, event.jobId, session.kind, session.credential]);
  }
}

/** Only the exact audit-refusal routine may consume a contractor credential without binding it. */
type RecordAuditExportRefusal = (actor: { membershipId: string; identityUserId: string }, action: "create" | "list") => Promise<void>;
async function recordAuditExportRefusal(client: PoolClient, context: VerifiedTenantContext,
  ...[actor, action]: Parameters<RecordAuditExportRefusal>): Promise<void> {
  const session = sessionReferences.get(context);
  if (session?.kind !== "contractor_practice" || session.membershipId !== actor.membershipId)
    throw new RequestBindingRefusedError("contractor_practice");
  await client.query("SELECT app.lp11_record_audit_export_refusal($1,$2,$3,$4,$5)",
    [session.credential, context.tenantId, actor.membershipId, actor.identityUserId, action]);
}

/** Only an active approval transaction may bind after its established locks. */
export async function bindAfterLocks(database: TenantTransaction, context: VerifiedTenantContext): Promise<void> {
  const binding = lateBindings.get(database)?.get(context);
  if (!binding || binding.complete) throw new InvalidTenantContextError();
  await bindRequest(database.$client, context);
  binding.complete = true;
}

/**
 * Session-bearing contexts bind first except the exact retained boundaries.
 * Approval must complete the same binding after its locks and before commit.
 */
export async function withTenant<T>(
  pool: Pool,
  context: VerifiedTenantContext,
  work: (database: TenantTransaction, recordRefusal?: RecordAuditExportRefusal) => Promise<T>,
  deferredBinding?: DeferredBinding,
): Promise<T> {
  if (!genuineTenantContexts.has(context) || typeof context.tenantId !== "string" || !UUID.test(context.tenantId)) {
    throw new InvalidTenantContextError();
  }

  if (deferredBinding !== undefined && !["identity-sso", "identity-oidc", "identity-sso-required", "shadow-persist",
    "practice-switch-off", "contractor-session-revoke", "commercial-integrity-read", "commercial-integrity-read-family",
    "evidence-pack-approval", "audit-export-refusal"].includes(deferredBinding)) throw new InvalidTenantContextError();
  const client = await pool.connect();
  let database: TenantTransaction | undefined;
  try {
    await client.query("BEGIN");
    if (deferredBinding === undefined) await bindRequest(client, context);
    if (deferredBinding === "commercial-integrity-read" || deferredBinding === "commercial-integrity-read-family") {
      await bindRequest(client, context, true);
    }
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.tenantId]);
    database = drizzle(client, { schema }) as TenantTransaction;
    if (sessionReferences.has(context)) requestTransactions.add(database);
    const late = deferredBinding === "evidence-pack-approval" ? { complete: false } : undefined;
    if (late) {
      const contexts = new WeakMap<VerifiedTenantContext, LateBinding>();
      contexts.set(context, late);
      lateBindings.set(database, contexts);
    }
    const result = deferredBinding === "audit-export-refusal"
      ? await work(database, (actor, action) => recordAuditExportRefusal(client, context, actor, action))
      : await work(database);
    if (late && !late.complete) throw new RequestBindingRefusedError(sessionReferences.get(context)?.kind ?? "real");
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    if (database) lateBindings.delete(database);
    client.release();
  }
}
