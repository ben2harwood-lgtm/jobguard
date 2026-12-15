import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { identityCookieOptions, identitySessionCookieName, identityStatus } from "@jobguard/api/identity";
import { identityApplication, identityClientAddress } from "../../../lib/identity-server";
import { pilotIdentityRequest } from "../../../lib/pilot-identity-server";
import { pairingCookie, practiceCookieOptions } from "../../../lib/linked-practice-entry";
const operativeSessionSeconds = 12 * 60 * 60;

// C4: anonymous one-time code redeem from the operative's phone. Origin-checked, charged to the
// Cloudflare client address window, and a uniform INVALID_CODE for every refusal. A live prior session
// on this device is replaced only with its own CSRF token, and is then revoked.
export async function POST(request: Request) {
  const address = identityClientAddress(request);
  if (process.env.JOBGUARD_ENV === "pilot_no_charge") return pilotIdentityRequest(request, async (app, credentials, reply) => {
    const session = await app.requireOperatives().redeem(await request.json(), address, credentials.origin,
      { sessionToken: credentials.sessionToken, csrfToken: credentials.csrfToken });
    return reply({ version: "operative-signed-in.v1", environment: app.environment, csrfToken: session.csrfToken }, session.sessionToken);
  });
  try {
    const application = identityApplication();
    const previous = (await cookies()).get(identitySessionCookieName())?.value;
    const session = await application.requireOperatives().redeem(await request.json(), address, request.headers.get("origin") ?? undefined,
      { sessionToken: previous, csrfToken: request.headers.get("x-csrf-token") ?? undefined });
    const response = NextResponse.json({ version: "operative-signed-in.v1", environment: application.environment, csrfToken: session.csrfToken },
      { headers: { "Cache-Control": "no-store" } });
    // Both credentials live 12 hours, like the database sessions (C4b; the identity cookie was 24 h).
    response.cookies.set(identitySessionCookieName(), session.sessionToken, { ...identityCookieOptions, maxAge: operativeSessionSeconds });
    const secure = new URL(request.url).protocol === "https:";
    response.cookies.set("jg_session", session.siteToken, { ...practiceCookieOptions(secure), maxAge: operativeSessionSeconds });
    // A shared browser may still hold another person's practice pairing; it never belongs to this operative.
    response.cookies.set(pairingCookie, "", { ...practiceCookieOptions(secure), maxAge: 0 });
    return response;
  } catch (error) { const { code, status } = identityStatus(error); return NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } }); }
}
