import { NextResponse } from "next/server";
import { identityCookieOptions, identityStatus } from "@jobguard/api/identity";
import { identityApplication, identityCredentials } from "../../../lib/identity-server";
import { pairingCookie, practiceCookieOptions } from "../../../lib/linked-practice-entry";
import { pilotIdentityRequest } from "../../../lib/pilot-identity-server";
export async function POST(request:Request) {
  if (process.env.JOBGUARD_ENV === "pilot_no_charge") return pilotIdentityRequest(request, async (app, credentials, reply) => {
    const session = await app.verify(await request.json(), credentials.origin, credentials);
    return reply({ version: "identity-verified.v1", environment: app.environment, csrfToken: session.csrfToken }, session.sessionToken);
  });
  try {
    const application=identityApplication(), prior=await identityCredentials(request);
    const session=await application.verify(await request.json(),request.headers.get("origin")??undefined);
    // C4b: a shared phone may still hold someone else's sign-in (for example an operative's code session and
    // its linked site session). End the prior identity session when its CSRF token came with this request
    // (its linked site session then ends at commit), and in every case drop the site cookies, so the new
    // person never acts through the previous person's site session.
    if (prior.sessionToken && prior.csrfToken) await application.signout(prior).catch(() => undefined);
    const response=NextResponse.json({version:"identity-verified.v1",environment:"synthetic_demo",csrfToken:session.csrfToken},{headers:{"Cache-Control":"no-store"}});
    response.cookies.set("jobguard_session",session.sessionToken,{...identityCookieOptions,maxAge:identityCookieOptions.maxAge/1000});
    const secure=new URL(request.url).protocol === "https:";
    response.cookies.set("jg_session","",{...practiceCookieOptions(secure),maxAge:0});
    response.cookies.set(pairingCookie,"",{...practiceCookieOptions(secure),maxAge:0});
    return response;
  }catch(error){const {code,status}=identityStatus(error);return NextResponse.json({code},{status,headers:{"Cache-Control":"no-store"}});}
}
