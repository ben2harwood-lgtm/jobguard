import type { Pool } from "pg";
import { z } from "zod";
import { ConnectorExceptionError, connectorExceptionFailureV1, connectorExceptionHttpStatus } from "@jobguard/core";
import { ConnectorExceptionsRepository, connectorExceptionFailure } from "@jobguard/db";
const principalV1 = z.object({ version: z.literal("contractor-principal.v1"), sessionId: z.string().uuid() }).strict();
/** EP-D6/D6b. Only a persisted human contractor session; the database authorises each list and the ack again. */
export class ConnectorExceptionsApplication {
  private readonly repository: ConnectorExceptionsRepository;
  constructor(pool: Pool) { this.repository = new ConnectorExceptionsRepository(pool); }
  private session(raw: unknown) {
    if (process.env.JOBGUARD_ENV !== "synthetic_demo") throw new ConnectorExceptionError("MODE_FORBIDDEN");
    const parsed = principalV1.safeParse(raw);
    if (!parsed.success) throw new ConnectorExceptionError("UNAUTHENTICATED");
    return parsed.data.sessionId;
  }
  list(principal: unknown) { return this.repository.list(this.session(principal)); }
  acknowledge(principal: unknown, raw: unknown) { return this.repository.acknowledge(this.session(principal), raw); }
  acknowledgeInbound(principal: unknown, raw: unknown) { return this.repository.acknowledgeInbound(this.session(principal), raw); }
}
export function connectorExceptionHttpFailure(error: unknown) {
  const failure = connectorExceptionFailure(error), status = connectorExceptionHttpStatus(failure.code);
  return { status, body: connectorExceptionFailureV1.parse({ version: "connector-exception-error.v1", code: failure.code, recoverable: status === 503 }) };
}
