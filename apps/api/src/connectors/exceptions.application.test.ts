import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectorExceptionsRepository } from "@jobguard/db";
import { ConnectorExceptionsApplication, connectorExceptionHttpFailure } from "./exceptions.application.js";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const principal = (sessionId = randomUUID()) => ({ version: "contractor-principal.v1", sessionId });
it("refuses machine or connector principals and production before any database access", () => {
  const pool = new Pool(), app = new ConnectorExceptionsApplication(pool), query = vi.spyOn(pool, "query"), connect = vi.spyOn(pool, "connect");
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  for (const p of [{ version: "connector-principal.v1", bindingId: randomUUID() }, { sessionId: randomUUID(), actor: "machine" }, { ...principal(), tenantId: randomUUID() }]) {
    expect(() => app.list(p)).toThrow("UNAUTHENTICATED");
  }
  vi.stubEnv("JOBGUARD_ENV", "production");
  expect(() => app.list(principal())).toThrow("MODE_FORBIDDEN");
  expect(query).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
});
it("passes only the session; an ack with an actor, tenant, role or bad reason is refused before database access", async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const pool = new Pool(), app = new ConnectorExceptionsApplication(pool), p = principal(), connect = vi.spyOn(pool, "connect");
  const list = vi.spyOn(ConnectorExceptionsRepository.prototype, "list").mockResolvedValue({} as never);
  await app.list(p); expect(list).toHaveBeenCalledWith(p.sessionId);
  const input = { version: "connector-exception-ack.v1", commandId: randomUUID(), kind: "quarantine", target: randomUUID(), reason: "Fictional: checked" };
  for (const bad of [{ actorMembershipId: randomUUID() }, { tenantId: randomUUID() }, { role: "finance" }, { reason: "" }, { reason: "   " }, { reason: "x".repeat(501) }, { kind: "refusal" }]) {
    await expect(app.acknowledge(p, { ...input, ...bad })).rejects.toMatchObject({ code: "INVALID_COMMAND" });
  }
  expect(connect).not.toHaveBeenCalled();
});
it("maps every contract code to its HTTP status and never echoes database detail", () => {
  expect(connectorExceptionHttpFailure(Object.assign(new Error("ALREADY_CLEARED"), { code: "P0001" }))).toEqual({ status: 409, body: { version: "connector-exception-error.v1", code: "ALREADY_CLEARED", recoverable: false } });
  expect(connectorExceptionHttpFailure(Object.assign(new Error("x"), { code: "P0002" })).status).toBe(404);
  expect(connectorExceptionHttpFailure(new Error("secret detail")).body).toEqual({ version: "connector-exception-error.v1", code: "DATABASE_UNAVAILABLE", recoverable: true });
});
