import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ConnectorExceptionsApplication, connectorExceptionHttpFailure } from "@jobguard/api/workspace";
import { ConnectorExceptionError } from "@jobguard/core";
import { syntheticPool } from "../../../lib/synthetic-server";
import { isTrustedBrowserOrigin } from "../origin";
const headers = { "cache-control": "no-store" };
async function application() {
  // Mode first: outside synthetic_demo the answer is 403 MODE_FORBIDDEN, never a pool or session error.
  if (process.env.JOBGUARD_ENV !== "synthetic_demo") throw new ConnectorExceptionError("MODE_FORBIDDEN");
  const sessionId = (await cookies()).get("jg_session")?.value;
  return { app: new ConnectorExceptionsApplication(syntheticPool()), principal: { version: "contractor-principal.v1", sessionId } };
}
function failure(error: unknown) { const { status, body } = connectorExceptionHttpFailure(error); return NextResponse.json(body, { status, headers }); }
/** EP-D6: the connector exceptions the caller's role may see (each list is authorised again in the database). */
export async function GET() {
  try { const { app, principal } = await application(); return NextResponse.json(await app.list(principal), { headers }); }
  catch (error) { return failure(error); }
}
/** EP-D6/D6b: acknowledge one quarantine row, delivery or rejected inbound delivery report with a reason (finance only,
 * checked in the database). The body's version picks the contract; anything else is refused by the contract's schema. */
export async function POST(request: Request) {
  if (!isTrustedBrowserOrigin(request)) return failure(Object.assign(new Error("NOT_FOUND"), { code: "P0002" }));
  try {
    const { app, principal } = await application(), body: unknown = await request.json().catch(() => undefined);
    const inbound = typeof body === "object" && body !== null && (body as { version?: unknown }).version === "connector-exception-inbound-ack.v1";
    return NextResponse.json(await (inbound ? app.acknowledgeInbound(principal, body) : app.acknowledge(principal, body)), { headers });
  }
  catch (error) { return failure(error); }
}
