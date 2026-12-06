import type { Pool } from "pg";
import {
  ContractorError, ConnectorExceptionError, connectorExceptionAckResultV1, connectorExceptionAckV1, connectorExceptionErrorCodes, connectorExceptionsV2,
  connectorExceptionInboundAckResultV1, connectorExceptionInboundAckV1,
} from "@jobguard/core";
import { contractorSessionContext } from "./contractor-session-context.js";
import { RequestBindingRefusedError } from "./request-binding-error.js";
import { withTenant } from "./tenant-context.js";

/** Database refusals become the contract's codes; nothing else (and no caller input) leaks. */
export function connectorExceptionFailure(error: unknown): ConnectorExceptionError {
  if (error instanceof ConnectorExceptionError) return error;
  if (error instanceof RequestBindingRefusedError) return new ConnectorExceptionError("NOT_FOUND");
  if (error instanceof ContractorError) {
    return new ConnectorExceptionError(error.code === "UNAUTHENTICATED" ? "UNAUTHENTICATED" : error.code === "MODE_FORBIDDEN" ? "MODE_FORBIDDEN" : "NOT_FOUND");
  }
  const e = error as { code?: string; message?: string };
  const known = connectorExceptionErrorCodes.find(code => e.message === code);
  if (known) return new ConnectorExceptionError(known);
  if (e.code === "23505") return new ConnectorExceptionError("COMMAND_CONFLICT");
  if (e.code === "P0002" || e.code === "42501" || e.code === "INVALID_TENANT_CONTEXT") return new ConnectorExceptionError("NOT_FOUND");
  return new ConnectorExceptionError("DATABASE_UNAVAILABLE", { cause: error });
}

/** EP-D6/D6b. Human contractor session only; every list and both acks are authorised again in SQL (0793, 0795). */
export class ConnectorExceptionsRepository {
  constructor(private readonly pool: Pool) {}
  async list(sessionId: string) {
    try {
      const context = await contractorSessionContext(this.pool, sessionId);
      const value = await withTenant(this.pool, context, async db =>
        (await db.$client.query<{ value: unknown }>("SELECT app.connector_exceptions($1) value", [sessionId])).rows[0]!.value);
      return connectorExceptionsV2.parse(value);
    } catch (error) { throw connectorExceptionFailure(error); }
  }
  async acknowledge(sessionId: string, raw: unknown) {
    const parsed = connectorExceptionAckV1.safeParse(raw);
    if (!parsed.success) throw new ConnectorExceptionError("INVALID_COMMAND");
    const i = parsed.data;
    try {
      const context = await contractorSessionContext(this.pool, sessionId);
      const value = await withTenant(this.pool, context, async db =>
        (await db.$client.query<{ value: unknown }>("SELECT app.connector_exception_ack($1,$2,$3,$4,$5) value", [sessionId, i.commandId, i.kind, i.target, i.reason])).rows[0]!.value);
      return connectorExceptionAckResultV1.parse(value);
    } catch (error) { throw connectorExceptionFailure(error); }
  }
  async acknowledgeInbound(sessionId: string, raw: unknown) {
    const parsed = connectorExceptionInboundAckV1.safeParse(raw);
    if (!parsed.success) throw new ConnectorExceptionError("INVALID_COMMAND");
    const i = parsed.data;
    try {
      const context = await contractorSessionContext(this.pool, sessionId);
      const value = await withTenant(this.pool, context, async db =>
        (await db.$client.query<{ value: unknown }>("SELECT app.connector_exception_ack_inbound($1,$2,$3,$4,$5) value", [sessionId, i.commandId, i.namespace, i.eventId, i.reason])).rows[0]!.value);
      return connectorExceptionInboundAckResultV1.parse(value);
    } catch (error) { throw connectorExceptionFailure(error); }
  }
}
