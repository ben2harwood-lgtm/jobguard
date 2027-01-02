import { NextResponse } from "next/server";
import { identityCookieOptions, identityStatus } from "@jobguard/api/identity";
import { identityApplication, identityCredentials } from "../../../lib/identity-server";
import { pairingCookie, practiceCookieOptions } from "../../../lib/linked-practice-entry";

/** V2 only: the signed-in person deletes their own account. The cookies go only once the database says it is done. */
export async function POST(request: Request) {
  try {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") return NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    const result = await identityApplication().deleteAccount(await request.json(), await identityCredentials(request));
    const response = NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
    const secure = new URL(request.url).protocol === "https:";
    response.cookies.set("jobguard_session", "", { ...identityCookieOptions, maxAge: 0 });
    response.cookies.set("jg_session", "", { ...practiceCookieOptions(secure), maxAge: 0 });
    response.cookies.set(pairingCookie, "", { ...practiceCookieOptions(secure), maxAge: 0 });
    return response;
  } catch (error) {
    const { code, status } = identityStatus(error);
    return NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
