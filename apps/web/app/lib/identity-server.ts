import "server-only";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { createIdentityApplication, identityStatus, trustedClientAddress, type IdentityApplication } from "@jobguard/api/identity";
const registry=globalThis as typeof globalThis & {__jobguardIdentityApplication?:IdentityApplication};
export function identityClientAddress(request: Request): string {
  // Only a deployment whose every request comes through the Cloudflare edge (Workers, or the pilot tunnel: PH-2) may
  // supply this identity. Local/Node requests retain the shared fail-closed bucket, even with CF headers.
  return trustedClientAddress(process.env, request.headers.get("cf-connecting-ip")) ?? "web-bootstrap";
}
export function identityApplication() {
  // Never retain a Worker socket between requests; release closes the connection.
  if (process.env.JOBGUARD_HOSTING === "cloudflare") return webIdentityApplication(createIdentityApplication(process.env,{max:1,maxUses:1}));
  return registry.__jobguardIdentityApplication??=webIdentityApplication(createIdentityApplication(process.env));
}
// The existing verify adapter supplies the origin; bind invitation switching to this request's old session too.
function webIdentityApplication(application:IdentityApplication):IdentityApplication {
  const verify=application.verify;
  application.verify=async(raw,origin)=>verify.call(application,raw,origin,{
    sessionToken:(await cookies()).get("jobguard_session")?.value,
    csrfToken:(await headers()).get("x-csrf-token")??undefined,
  });
  return application;
}
export async function identityReply(work:()=>Promise<unknown>) {
  try {return NextResponse.json(await work(),{headers:{"Cache-Control":"no-store"}});}
  catch(error) {const {code,status}=identityStatus(error);return NextResponse.json({code},{status,headers:{"Cache-Control":"no-store"}});}
}
/** PILOT-EDGE-1: true when the caller sent no identity session cookie at all. Routes check it before reading their input,
 *  so a signed-out caller is refused as signed out instead of being told about the input. A caller who sends a session
 *  (valid or not) goes on exactly as before; the session itself is still checked where it was. */
export async function noIdentitySession() {
  return !(await cookies()).get("jobguard_session")?.value;
}
export async function identityCredentials(request:Request) {
  return {sessionToken:(await cookies()).get("jobguard_session")?.value,origin:request.headers.get("origin")??undefined,csrfToken:request.headers.get("x-csrf-token")??undefined,tenantHeader:request.headers.get("x-tenant-id")??undefined};
}

export async function closeIdentityApplication() {
  const application=registry.__jobguardIdentityApplication;
  delete registry.__jobguardIdentityApplication;
  if(application)await application.provider.repository.pool.end();
}
