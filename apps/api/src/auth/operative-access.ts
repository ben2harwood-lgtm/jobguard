import { createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { AuthError } from "./auth-provider.js";
import type { PersistedAuthProvider } from "./persisted-auth-provider.js";
import { resolveVerifiedTenantContext, type TenantRequestCredentials } from "./principal-bridge.js";

/**
 * C4 (Enterprise R1): an owner adds an operative who has no company email and reads them a
 * one-time code; the operative redeems it on the phone for a fresh 12-hour session bound to that
 * one membership. Plan: docs/planning/enterprise-r1-c4-operative-signin-plan.md (rev 3).
 *
 * The code (selector + secret) is returned once, to the owner, in a no-store POST response.
 * It never enters a URL, log, trace, audit payload or security event; only its row id does.
 */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SELECTOR_LENGTH = 8, SECRET_LENGTH = 12;
const codePattern = new RegExp(`^[${CROCKFORD}]{${SELECTOR_LENGTH + SECRET_LENGTH}}$`, "u");
const tenant = z.guid({ error: "Invalid uuid" });

export const operativeAddV1 = z.object({ version: z.literal("operative-add.v1"), requested_tenant_id: tenant,
  displayName: z.string().trim().min(1).max(80) }).strict();
export const operativeCommandV1 = z.object({ version: z.literal("operative-command.v1"), requested_tenant_id: tenant,
  action: z.enum(["issue_code", "cancel_code", "sign_out_everywhere"]), membershipId: tenant }).strict();
export const operativeRosterQueryV1 = z.object({ version: z.literal("operative-roster-query.v1"), requested_tenant_id: tenant }).strict();
/** Accepts what an operative types: spaces, hyphens, lower case, and I/L/O read as 1/1/0. */
export const operativeRedeemV1 = z.object({ version: z.literal("operative-redeem.v1"),
  code: z.string().max(64).transform(value => normaliseOperativeCode(value)).pipe(z.string().regex(codePattern)) }).strict();

export const operativeAccessResultV1 = z.object({ version: z.literal("operative-access-result.v1"), membershipId: tenant,
  codeId: tenant.optional(), expiresAt: z.string().optional(), auditId: tenant }).strict();
export const operativeRosterV1 = z.object({ version: z.literal("operative-roster.v1"), codesBlocked: z.boolean(),
  operatives: z.array(z.object({ membershipId: tenant, displayName: z.string(), addedAt: z.string(),
    openCodeExpiresAt: z.string().nullable(), lastSignInAt: z.string().nullable() }).strict()) }).strict();

export type OperativeCodeRefusal = "OPERATIVE_ADMIN_REFUSED" | "OPERATIVE_SSO_REQUIRED" | "OPERATIVE_REISSUE_LIMIT" | "OPERATIVE_SYNTHETIC_ONLY";
export class OperativeAccessError extends Error {
  constructor(readonly code: OperativeCodeRefusal) { super(code); this.name = "OperativeAccessError"; }
}

export function normaliseOperativeCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]/gu, "").replace(/[IL]/gu, "1").replace(/O/gu, "0");
}
/** 32 symbols divide 256 exactly, so masking crypto bytes is uniform: no rejection needed. */
function randomSymbols(length: number, bytes: (n: number) => Buffer): string {
  return Array.from(bytes(length), byte => CROCKFORD[byte & 31]).join("");
}
export function formatOperativeCode(selector: string, secret: string): string {
  return `${selector}${secret}`.match(/.{4}/gu)!.join("-");
}

export interface OperativeAccessOptions {
  /** Versioned code keys; the highest version issues, each row is verified with its own version. */
  readonly keys: ReadonlyMap<number, string>;
  /** Redeem tries per client address per 10 minutes. A site gang behind one NAT shares it. */
  readonly ipLimit?: number;
  readonly bytes?: (n: number) => Buffer;
}

export class OperativeAccessApplication {
  private readonly derived = new Map<number, Buffer>();
  private readonly issueVersion: number;
  private readonly ipLimit: number;
  private readonly bytes: (n: number) => Buffer;
  constructor(readonly provider: PersistedAuthProvider, readonly allowedOrigin: string, options: OperativeAccessOptions) {
    for (const [version, secret] of options.keys) {
      if (!Number.isInteger(version) || version < 1 || version > 9 || secret.length < 32) throw new Error("Operative code key is invalid");
      this.derived.set(version, Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), `operative-code.v${version}`, 32)));
    }
    if (!this.derived.size) throw new Error("Operative code key is missing");
    this.issueVersion = Math.max(...this.derived.keys());
    this.ipLimit = options.ipLimit ?? 10;
    if (!Number.isInteger(this.ipLimit) || this.ipLimit < 1 || this.ipLimit > 1000) throw new Error("Operative redeem limit is invalid");
    this.bytes = options.bytes ?? randomBytes;
    if (provider.environment === "pilot_no_charge" && !allowedOrigin.startsWith("https://")) throw new Error("Operative codes need an https origin");
  }

  private requireOrigin(origin: string | undefined): void {
    // C4 rides the contractor organisation model, which is synthetic-only today (its plan feature
    // and operative membership guard require the synthetic database). Pilot and production are
    // refused, before any database work, until the approved pilot entitlement path exists.
    if (this.provider.environment !== "synthetic_demo") throw new OperativeAccessError("OPERATIVE_SYNTHETIC_ONLY");
    if (origin !== this.allowedOrigin) throw new AuthError("ORIGIN_FORBIDDEN");
  }
  private digest(version: number, selector: string, secret: string): string {
    const key = this.derived.get(version);
    if (!key) throw new AuthError("INVALID_CODE");
    return createHmac("sha256", key).update(`operative-code.v${version}:${selector}:${secret}`).digest("hex");
  }
  /** No trusted client address (off the Cloudflare ingress) means one shared bucket: give it its own, higher limit. */
  private limitFor(clientAddress: string): number {
    return clientAddress === "web-bootstrap" || clientAddress === "unknown" ? Math.min(1000, this.ipLimit * 10) : this.ipLimit;
  }
  private sessionDigest(credentials: TenantRequestCredentials): string {
    return this.provider.digest(`session:${credentials.sessionToken}`);
  }
  private owner(credentials: TenantRequestCredentials, requestedTenantId: string) {
    this.requireOrigin(credentials.origin);
    // Verified session, CSRF and membership first; SQL re-derives the owner under the tenant lock.
    return resolveVerifiedTenantContext(this.provider, { ...credentials, requestedTenantId }, this.allowedOrigin);
  }
  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.provider.repository.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw refusal(error);
    } finally { client.release(); }
  }
  /** Issue under a fresh selector, retrying the rare selector collision (unique violation). */
  private async withCode<T>(run: (code: { id: string; selector: string; secret: string; digest: string }) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      const selector = randomSymbols(SELECTOR_LENGTH, this.bytes), secret = randomSymbols(SECRET_LENGTH, this.bytes);
      const code = { id: randomUUID(), selector, secret, digest: this.digest(this.issueVersion, selector, secret) };
      try { return { code, result: await run(code) }; }
      catch (error) {
        const selectorTaken = (error as { code?: string; constraint?: string }).code === "23505"
          && (error as { constraint?: string }).constraint === "operative_access_code_selector_key";
        if (!selectorTaken || attempt >= 2) throw error;
      }
    }
  }

  async add(raw: unknown, credentials: TenantRequestCredentials) {
    const input = operativeAddV1.parse(raw);
    await this.owner(credentials, input.requested_tenant_id);
    const { code, result } = await this.withCode(code => this.inTransaction(async client =>
      (await client.query<{ r: unknown }>("SELECT identity.operative_add($1,$2,$3,$4,$5,$6,$7) r",
        [this.sessionDigest(credentials), input.requested_tenant_id, input.displayName, code.id, code.selector, code.digest, this.issueVersion])).rows[0]?.r));
    return { ...operativeAccessResultV1.parse(result), code: formatOperativeCode(code.selector, code.secret) };
  }

  async command(raw: unknown, credentials: TenantRequestCredentials) {
    const input = operativeCommandV1.parse(raw);
    await this.owner(credentials, input.requested_tenant_id);
    const session = this.sessionDigest(credentials);
    if (input.action === "issue_code") {
      const { code, result } = await this.withCode(code => this.inTransaction(async client =>
        (await client.query<{ r: unknown }>("SELECT identity.operative_issue_code($1,$2,$3,$4,$5,$6,$7) r",
          [session, input.requested_tenant_id, input.membershipId, code.id, code.selector, code.digest, this.issueVersion])).rows[0]?.r));
      return { ...operativeAccessResultV1.parse(result), code: formatOperativeCode(code.selector, code.secret) };
    }
    const routine = input.action === "cancel_code" ? "identity.operative_cancel_code" : "identity.operative_sign_out_everywhere";
    const result = await this.inTransaction(async client =>
      (await client.query<{ r: unknown }>(`SELECT ${routine}($1,$2,$3) r`, [session, input.requested_tenant_id, input.membershipId])).rows[0]?.r);
    return operativeAccessResultV1.parse(result);
  }

  async roster(raw: unknown, credentials: TenantRequestCredentials) {
    const input = operativeRosterQueryV1.parse(raw);
    await this.owner(credentials, input.requested_tenant_id);
    const result = await this.inTransaction(async client =>
      (await client.query<{ r: unknown }>("SELECT identity.operative_roster($1,$2) r", [this.sessionDigest(credentials), input.requested_tenant_id])).rows[0]?.r);
    return operativeRosterV1.parse(result);
  }

  /**
   * Anonymous. Every refusal (unknown selector, wrong secret, expired, used, cancelled, locked,
   * blocked tenant, removed operative) is the same INVALID_CODE after the same HMAC; the database
   * compares the candidate digest. A wrong guess is counted inside the committed transaction.
   */
  async redeem(raw: unknown, clientAddress: string, origin: string | undefined,
    previous: { sessionToken?: string | undefined; csrfToken?: string | undefined } = {}) {
    this.requireOrigin(origin);
    const parsed = operativeRedeemV1.safeParse(raw);
    if (!parsed.success) throw new AuthError("INVALID_CODE");
    // A live session on this device is replaced only with its own CSRF token (as verify and sign-out
    // require); otherwise neither that session nor the code is touched.
    const prior = previous.sessionToken ? await this.provider.authenticate(previous.sessionToken) : undefined;
    if (prior && (!previous.csrfToken || previous.csrfToken !== prior.csrfToken)) throw new AuthError("ORIGIN_FORBIDDEN");
    const selector = parsed.data.code.slice(0, SELECTOR_LENGTH), secret = parsed.data.code.slice(SELECTOR_LENGTH);
    const sessionToken = randomBytes(32).toString("base64url"), csrfToken = randomBytes(24).toString("base64url"), sessionId = randomUUID();
    // The contractor practice credential is a v4 UUID (randomUUID is CSPRNG), as every jg_session is.
    const siteToken = randomUUID();
    const outcome = await this.inTransaction(async client => {
      const begin = (await client.query<{ code_id: string | null; key_version: number; rate_limited: boolean }>(
        "SELECT * FROM identity.operative_redeem_begin($1,$2,$3)", [selector, this.provider.digest(`ip:${clientAddress}`), this.limitFor(clientAddress)])).rows[0];
      if (!begin || begin.rate_limited) return "rate_limited" as const;
      // The candidate is derived from the typed secret; the stored digest never leaves the database.
      const version = this.derived.has(begin.key_version) ? begin.key_version : this.issueVersion;
      const candidate = this.digest(version, selector, secret);
      const finish = (await client.query<{ outcome: string }>("SELECT * FROM identity.operative_redeem_finish($1,$2,$3,$4,$5,$6,$7)",
        [begin.code_id, selector, candidate, sessionId, this.provider.digest(`session:${sessionToken}`), csrfToken,
          prior && previous.sessionToken ? this.provider.digest(`session:${previous.sessionToken}`) : null])).rows[0];
      if (finish?.outcome !== "session") return "refused" as const;
      // C4b (0798): in the same transaction, a practice session bound to the same membership, so the
      // contractor site screens (which authenticate jg_session) work for this operative. Same expiry;
      // revoking the identity session revokes it.
      await client.query("SELECT identity.operative_site_session($1,$2)", [sessionId, siteToken]);
      return "session" as const;
    });
    if (outcome === "rate_limited") throw new AuthError("RATE_LIMITED");
    if (outcome !== "session") throw new AuthError("INVALID_CODE");
    return { sessionToken, csrfToken, siteToken };
  }

}

function refusal(error: unknown): unknown {
  const message = (error as { code?: string; message?: string })?.code === "42501" ? (error as { message: string }).message : undefined;
  if (message === "OPERATIVE_SSO_REQUIRED" || message === "OPERATIVE_REISSUE_LIMIT" || message === "OPERATIVE_SYNTHETIC_ONLY") return new OperativeAccessError(message);
  if (message === "OPERATIVE_ADMIN_REFUSED" || message === "MEMBER_ADMIN_REFUSED" || message === "FORBIDDEN"
    || message === "REQUEST_BINDING_REFUSED") return new OperativeAccessError("OPERATIVE_ADMIN_REFUSED");
  return error;
}

/** Keys come from typed configuration: AUTH_CODE_SECRET is version 1, AUTH_CODE_SECRET_V2 version 2. */
export function operativeCodeKeys(env: { AUTH_CODE_SECRET: string; AUTH_CODE_SECRET_V2?: string | undefined }): Map<number, string> {
  const keys = new Map<number, string>([[1, env.AUTH_CODE_SECRET]]);
  if (env.AUTH_CODE_SECRET_V2) keys.set(2, env.AUTH_CODE_SECRET_V2);
  return keys;
}
