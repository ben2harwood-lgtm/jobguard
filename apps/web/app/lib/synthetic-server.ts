import "server-only";
import { enforcePracticePair } from "./linked-practice-entry";
// V2 routes take the pairing check from here, so route tests that mock this module never load server-only code.
export { enforcePracticePair };
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { closeOutboundWorkerPool, authenticatePracticeSession, isBlankPracticeCompanyForContext, PracticeAccessError, RequestBindingRefusedError, withTenant } from "@jobguard/db";
import { readSyntheticDemo } from "@jobguard/db";
import { practiceModeOpen } from "./practice-mode";
import { SYNTHETIC_SESSION as WORKSPACE_SYNTHETIC_SESSION } from "@jobguard/api/workspace";
import { Pool } from "pg";
import type { JobSummary } from "./contracts";

export const SYNTHETIC_SESSION = WORKSPACE_SYNTHETIC_SESSION;
/** Cookie shape only; mode and persisted membership are enforced by syntheticPool/workspace and PracticeAccess. */
export function hasSyntheticSession(value: string | undefined) { return !!value && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value); }

/** Outside the synthetic demo (the pilot, any other deployment), a synthetic-only route refuses as signed out.
 *  PILOT-EDGE-2: it is a PracticeAccessError so practiceFailure answers 401 before a route's own failure mapper runs;
 *  as a plain Error, routes that mapped only their own errors rethrew it and answered an empty 500. Same message and code. */
export function syntheticUnavailable() {
  return Object.assign(new PracticeAccessError("UNAUTHENTICATED"), { message: "Synthetic workflow is unavailable" });
}

const poolRegistry = globalThis as typeof globalThis & { __jobguardSyntheticPool?: Pool };
export function syntheticPool() {
  if (!practiceModeOpen()) throw syntheticUnavailable();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw Object.assign(new Error("Database configuration is unavailable"), { code: "DATABASE_UNAVAILABLE" });
  // Workers cannot share sockets across requests. maxUses closes on release,
  // including transaction clients; there are no idle sockets/timers to retain.
  if (process.env.JOBGUARD_HOSTING === "cloudflare") return new Pool({ connectionString, max: 3, maxUses: 1, connectionTimeoutMillis: 10_000, application_name: "jobguard-cloudflare-synthetic-demo" });
  poolRegistry.__jobguardSyntheticPool ??= new Pool({ connectionString, max: 12, application_name: "jobguard-vercel-synthetic-demo" });
  return poolRegistry.__jobguardSyntheticPool;
}

export async function closeSyntheticPool() {
  const pool = poolRegistry.__jobguardSyntheticPool;
  delete poolRegistry.__jobguardSyntheticPool;
  await Promise.all([pool?.end(), closeOutboundWorkerPool()]);
}

/** There is deliberately no static/no-database success path. */
export async function syntheticWorkspace() {
  if (!practiceModeOpen()) throw Object.assign(new Error("Synthetic session is unavailable"), {code:"UNAUTHENTICATED"});
  const token=(await cookies()).get("jg_session")?.value;
  const auth=await authenticatePracticeSession(syntheticPool(),token);
  const linked = await enforcePracticePair(syntheticPool(), token);
  const blankCompany = await isBlankPracticeCompanyForContext(syntheticPool(), auth.digest, auth.context);
  const seeded = linked || blankCompany ? { tenant: { id: auth.context.tenantId }, tenants: [{ id: auth.context.tenantId, name: "Builder's practice firm" }] } : await readSyntheticDemo(syntheticPool(), auth.digest);
  const jobs=await withTenant(syntheticPool(),auth.context,async db=>(await db.$client.query<{id:string;title:string;status:string;revision:number;customerLabel?:string;siteLabel?:string}>("SELECT id,title,status,revision FROM app.job WHERE tenant_id=$1 AND practice_session_digest=$2 AND practice_scenario='home' ORDER BY created_at,id",[auth.context.tenantId,auth.digest])).rows);
  return {
    blankCompany,
    linkedCompany: linked,
    tenants: seeded.tenants,
    jobs: jobs.map((job): JobSummary => ({
      id: job.id, tenantId: seeded.tenant.id, title: job.title,
      customerLabel: job.customerLabel??"Details needed", siteLabel: job.siteLabel||"Details needed", status: job.status as JobSummary["status"],
      document: job.title === "Kitchen extension"
        ? { kind: "quote", reference: "Q-1007", delivery: "delivered" }
        : job.title === "Loft conversion"
          ? { kind: "quote", reference: "Q-1008", delivery: "queued" }
          : { kind: "none", reference: null, delivery: "not_sent" },
      customerPayment: "not_due",
      pilotNoCharge: true, updatedLabel: "", practice: false,
    })),
  };
}

export function practiceFailure(error:unknown) {
 const code=error instanceof PracticeAccessError?error.code:error instanceof RequestBindingRefusedError?(error.sessionKind==="practice"?"UNAUTHENTICATED":"FORBIDDEN"):undefined;
 if(code===undefined)return null;
 return NextResponse.json({code},{status:code==="UNAUTHENTICATED"?401:code==="NOT_FOUND"?404:403,headers:{"Cache-Control":"no-store"}});
}
