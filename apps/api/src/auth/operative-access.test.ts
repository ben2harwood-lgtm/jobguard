import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AuthError } from "./auth-provider.js";
import { identityStatus } from "./identity-http.js";
import {
  formatOperativeCode, normaliseOperativeCode, OperativeAccessApplication, OperativeAccessError, operativeAddV1,
  operativeCodeKeys, operativeCommandV1, operativeRedeemV1,
} from "./operative-access.js";
import type { PersistedAuthProvider } from "./persisted-auth-provider.js";

const key = "operative-access-test-key-0123456789abcdef";
const origin = "https://jobguard.fictional.invalid";

/** A pool that records every statement and answers the two redeem steps. */
function fakeProvider(answer: (sql: string, values: unknown[]) => unknown[] = () => [], environment = "synthetic_demo",
  live: Record<string, { csrfToken: string }> = {}) {
  const statements: { sql: string; values: unknown[] }[] = [];
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => { statements.push({ sql, values }); return { rows: answer(sql, values) }; }),
    release: vi.fn(),
  };
  const provider = {
    environment,
    authenticate: async (token: string) => live[token],
    digest: (value: string) => createHmac("sha256", key).update(value).digest("hex"),
    repository: { pool: { connect: async () => client } },
  } as unknown as PersistedAuthProvider;
  return { provider, statements, client };
}

describe("operative code format", () => {
  it("normalises what an operative types and formats in groups of four", () => {
    expect(normaliseOperativeCode(" abcd-efgh ijkl-mn0p-qrst ")).toBe("ABCDEFGH1JK1MN0PQRST");
    expect(normaliseOperativeCode("oOiIlL")).toBe("001111");
    expect(formatOperativeCode("ABCDEFGH", "JKMNPQRSTVWX")).toBe("ABCD-EFGH-JKMN-PQRS-TVWX");
    expect(operativeRedeemV1.parse({ version: "operative-redeem.v1", code: "abcd-efgh-jkmn-pqrs-tvwx" }).code).toBe("ABCDEFGHJKMNPQRSTVWX");
    expect(operativeRedeemV1.safeParse({ version: "operative-redeem.v1", code: "ABCD-EFGH" }).success).toBe(false);
    expect(operativeRedeemV1.safeParse({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWU" }).success).toBe(false);
  });
  it("accepts only versioned, strict owner commands", () => {
    const tenant = "00000000-0000-4000-8000-000000000001";
    expect(operativeAddV1.parse({ version: "operative-add.v1", requested_tenant_id: tenant, displayName: "  Kofi " }).displayName).toBe("Kofi");
    expect(operativeAddV1.safeParse({ version: "operative-add.v1", requested_tenant_id: tenant, displayName: "Kofi", role: "admin" }).success).toBe(false);
    expect(operativeAddV1.safeParse({ version: "operative-add.v1", requested_tenant_id: tenant, displayName: "" }).success).toBe(false);
    expect(operativeCommandV1.safeParse({ version: "operative-command.v1", requested_tenant_id: tenant, action: "promote", membershipId: tenant }).success).toBe(false);
  });
});

describe("OperativeAccessApplication", () => {
  it("refuses short or missing keys, a bad limit and a plain-http pilot origin", () => {
    const { provider } = fakeProvider();
    expect(() => new OperativeAccessApplication(provider, origin, { keys: new Map() })).toThrow();
    expect(() => new OperativeAccessApplication(provider, origin, { keys: new Map([[1, "short"]]) })).toThrow();
    expect(() => new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]), ipLimit: 0 })).toThrow();
    const pilot = { ...provider, environment: "pilot_no_charge" } as PersistedAuthProvider;
    expect(() => new OperativeAccessApplication(pilot, "http://jobguard.fictional.invalid", { keys: new Map([[1, key]]) })).toThrow();
    expect(operativeCodeKeys({ AUTH_CODE_SECRET: key, AUTH_CODE_SECRET_V2: `${key}-v2` }).size).toBe(2);
  });

  it("redeem: wrong origin and malformed codes refuse before any database work", async () => {
    const { provider, statements } = fakeProvider();
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
    await expect(app.redeem({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" }, "198.51.100.7", "https://evil.invalid")).rejects.toMatchObject({ code: "ORIGIN_FORBIDDEN" });
    await expect(app.redeem({ version: "operative-redeem.v1", code: "nope" }, "198.51.100.7", origin)).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(statements).toEqual([]);
  });

  it("redeem: an unknown selector compares against a dummy and reports the same INVALID_CODE, never the code", async () => {
    const { provider, statements } = fakeProvider(sql => sql.includes("redeem_begin")
      ? [{ code_id: null, key_version: 1, rate_limited: false }]
      : sql.includes("redeem_finish") ? [{ outcome: "refused" }] : []);
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
    const error = await app.redeem({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" }, "198.51.100.7", origin).catch(e => e);
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe("INVALID_CODE");
    expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain("JKMNPQRSTVWX");
    const finish = statements.find(s => s.sql.includes("redeem_finish"))!;
    expect(finish.values[1]).toBe("ABCDEFGH"); // finish requires the selector, not just the code id
    // The candidate is derived from the typed secret; no stored digest came back from the database.
    expect(finish.values[2]).toMatch(/^[0-9a-f]{64}$/);
    // The client address reaches SQL only as a keyed digest, and the code never does.
    expect(JSON.stringify(statements)).not.toContain("198.51.100.7");
    expect(JSON.stringify(statements)).not.toContain("JKMNPQRSTVWX");
    expect(statements.map(s => s.sql.split(" ")[0])).toEqual(["BEGIN", "SELECT", "SELECT", "COMMIT"]);
    expect(statements.some(s => s.sql.includes("operative_site_session"))).toBe(false);
  });

  it("redeem: a session also links a practice session in the same transaction (C4b, 0798); a refusal never does", async () => {
    const { provider, statements } = fakeProvider(sql => sql.includes("redeem_begin")
      ? [{ code_id: "01960000-0000-4000-8000-000000000001", key_version: 1, rate_limited: false }]
      : sql.includes("redeem_finish") ? [{ outcome: "session" }] : []);
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
    const session = await app.redeem({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" }, "198.51.100.7", origin);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    expect(session.siteToken).toMatch(uuid);
    const finish = statements.find(s => s.sql.includes("redeem_finish"))!, link = statements.find(s => s.sql.includes("operative_site_session"))!;
    expect(link.values).toEqual([finish.values[3], session.siteToken]); // the identity session just issued, and the new practice credential
    expect(statements.map(s => s.sql.split(" ")[0])).toEqual(["BEGIN", "SELECT", "SELECT", "SELECT", "COMMIT"]);
  });

  it("redeem: a rate-limited address is RATE_LIMITED and still commits its window", async () => {
    const { provider, statements } = fakeProvider(sql => sql.includes("redeem_begin") ? [{ code_id: null, key_version: 1, rate_limited: true }] : []);
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
    await expect(app.redeem({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" }, "198.51.100.7", origin)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(statements.at(-1)!.sql).toBe("COMMIT");
  });

  it("redeem: the shared no-address bucket gets its own, higher limit", async () => {
    const { provider, statements } = fakeProvider(sql => sql.includes("redeem_begin") ? [{ code_id: null, key_version: 1, rate_limited: true }] : []);
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]), ipLimit: 10 });
    const code = { version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" };
    await app.redeem(code, "198.51.100.7", origin).catch(() => undefined);
    await app.redeem(code, "web-bootstrap", origin).catch(() => undefined);
    expect(statements.filter(s => s.sql.includes("redeem_begin")).map(s => s.values[2])).toEqual([10, 100]);
  });

  it("redeem: a live session on the device is replaced only with its own CSRF token", async () => {
    const answer = (sql: string) => sql.includes("redeem_begin") ? [{ code_id: null, key_version: 1, rate_limited: false }]
      : sql.includes("redeem_finish") ? [{ outcome: "refused" }] : [];
    const { provider, statements } = fakeProvider(answer, "synthetic_demo", { "live-token": { csrfToken: "c".repeat(32) } });
    const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
    const code = { version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" };
    await expect(app.redeem(code, "198.51.100.7", origin, { sessionToken: "live-token" })).rejects.toMatchObject({ code: "ORIGIN_FORBIDDEN" });
    await expect(app.redeem(code, "198.51.100.7", origin, { sessionToken: "live-token", csrfToken: "wrong".padEnd(32, "x") })).rejects.toMatchObject({ code: "ORIGIN_FORBIDDEN" });
    expect(statements).toEqual([]); // neither the prior session nor the code was touched
    await app.redeem(code, "198.51.100.7", origin, { sessionToken: "live-token", csrfToken: "c".repeat(32) }).catch(() => undefined);
    expect(statements.find(s => s.sql.includes("redeem_finish"))!.values[6]).toMatch(/^[0-9a-f]{64}$/);
    // A stale or foreign cookie is not a live session: it is neither checked nor revoked.
    await app.redeem(code, "198.51.100.7", origin, { sessionToken: "stale" }).catch(() => undefined);
    expect(statements.filter(s => s.sql.includes("redeem_finish")).at(-1)!.values[6]).toBeNull();
  });

  it("is refused outside the synthetic demo (pilot and production) before any database work", async () => {
    for (const environment of ["pilot_no_charge", "production"]) {
      const { provider, statements } = fakeProvider(() => [], environment);
      const app = new OperativeAccessApplication(provider, origin, { keys: new Map([[1, key]]) });
      await expect(app.redeem({ version: "operative-redeem.v1", code: "ABCD-EFGH-JKMN-PQRS-TVWX" }, "198.51.100.7", origin))
        .rejects.toMatchObject({ code: "OPERATIVE_SYNTHETIC_ONLY" });
      await expect(app.add({ version: "operative-add.v1", requested_tenant_id: "00000000-0000-4000-8000-000000000001", displayName: "Kofi" },
        { origin, sessionToken: "s", csrfToken: "c" })).rejects.toMatchObject({ code: "OPERATIVE_SYNTHETIC_ONLY" });
      expect(statements).toEqual([]);
    }
  });

  it("maps refusals to stable HTTP codes", () => {
    expect(identityStatus(new OperativeAccessError("OPERATIVE_SSO_REQUIRED"))).toEqual({ code: "OPERATIVE_SSO_REQUIRED", status: 409 });
    expect(identityStatus(new OperativeAccessError("OPERATIVE_REISSUE_LIMIT"))).toEqual({ code: "OPERATIVE_REISSUE_LIMIT", status: 429 });
    expect(identityStatus(new OperativeAccessError("OPERATIVE_ADMIN_REFUSED"))).toEqual({ code: "OPERATIVE_ADMIN_REFUSED", status: 403 });
  });
});
