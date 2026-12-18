import "server-only";
import type { Pool } from "pg";
import type { VerifiedTenantContext } from "@jobguard/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { v2FeatureMode } from "@jobguard/core";
import { authenticatePracticeSession, contractorSessionContext, RequestBindingRefusedError } from "@jobguard/db";
import { FirmProfileError, FirmProfileRepository } from "@jobguard/db";
import { AuthError, identityStatus } from "@jobguard/api/identity";
import { identityApplication } from "../../lib/identity-server";
import { isTrustedBrowserOrigin } from "../contractor/origin";
import { practiceFailure, syntheticPool } from "../../lib/synthetic-server";
import { pageSessionRefusal } from "../../lib/page-session";
const headers = { "Cache-Control": "no-store" };
async function profileContext(pool: Pool): Promise<VerifiedTenantContext> {
 const jar = await cookies();
 // CW-47: in the V2 pilot the builder's firm is their linked practice firm (its jobs and quotes are issued from there),
 // so its details are read and saved there, the same firm a pilot quote names and the customer replies to.
 const linked = jar.get("jg_session")?.value;
 if (linked && v2FeatureMode(process.env) === "pilot") return (await authenticatePracticeSession(pool, linked)).context;
 const identityToken = jar.get("jobguard_session")?.value;
 if (identityToken) {
  const identity = identityApplication(), signedIn = await identity.session(identityToken);
  if (signedIn.memberships.length !== 1) throw new FirmProfileError("FORBIDDEN");
  const context: VerifiedTenantContext = await identity.context({ sessionToken: identityToken, requestedTenantId: signedIn.memberships[0]!.tenantId,
   csrfToken: signedIn.csrfToken, origin: identity.allowedOrigin });
  return context;
 }
 const token = jar.get("jg_session")?.value;
 // Both home and contractor cookies are opaque UUIDs. Only an explicit
 // authentication refusal tries the other persisted session store.
 try { return (await authenticatePracticeSession(pool, token)).context; }
 catch (error) {
  if (!(error instanceof Error && error.message === "UNAUTHENTICATED")) throw error;
  return contractorSessionContext(pool, token ?? "");
 }
}
function failure(error: unknown) {
 if (error instanceof AuthError) { const { code, status } = identityStatus(error); return NextResponse.json({ code }, { status, headers }); }
 if (error instanceof FirmProfileError) return NextResponse.json({ code: error.code }, { status: error.code === "INVALID_PROFILE" ? 400 : 403, headers });
 if (error instanceof RequestBindingRefusedError || ["FORBIDDEN", "42501"].includes((error as { code?: string })?.code ?? "")) return NextResponse.json({ code: "FORBIDDEN" }, { status: 403, headers });
 if ((error as { code?: string })?.code === "INVALID_TENANT_CONTEXT") return NextResponse.json({ code: "FORBIDDEN" }, { status: 403, headers });
 if ((error as { code?: string })?.code === "UNAUTHENTICATED" || (error instanceof Error && error.message === "UNAUTHENTICATED")) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
 return practiceFailure(error) ?? NextResponse.json({ code: "DATABASE_UNAVAILABLE" }, { status: 503, headers });
}
// A designed page sends the session it was loaded under; after an account switch in another tab it is refused (409).
export async function GET(request: Request) {
 const switched = pageSessionRefusal(request, (await cookies()).get("jg_session")?.value);
 if (switched) return switched;
 try { const pool = syntheticPool(); const context: VerifiedTenantContext = await profileContext(pool); return NextResponse.json(await new FirmProfileRepository(pool).read(context), { headers }); }
 catch (error) { return failure(error); }
}
export async function POST(request: Request) {
 if (!isTrustedBrowserOrigin(request)) return NextResponse.json({ code: "FORBIDDEN" }, { status: 403, headers });
 try {
  const pool = syntheticPool(); const context: VerifiedTenantContext = await profileContext(pool);
  return NextResponse.json(await new FirmProfileRepository(pool).save(context, await request.json().catch(() => null)), { headers });
 } catch (error) { return failure(error); }
}
