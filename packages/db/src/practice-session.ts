import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { v2FeatureMode } from "@jobguard/core";
import { verifiedTenantContextFromMembership, withTenant, type AuthenticatedMembership } from "./tenant-context.js";
import { requireV2Features } from "./v2-feature-gate.js";

export class PracticeAccessError extends Error {
 constructor(readonly code: "UNAUTHENTICATED" | "NOT_FOUND" | "SYNTHETIC_MODE_REQUIRED") { super(code); }
}
export const practiceSessionV1 = z.string().uuid();
const principalV1 = z.object({tenant_id:z.string().uuid(),membership_id:z.string().uuid(),identity_user_id:z.string().uuid(),owner_digest:z.string().regex(/^[0-9a-f]{64}$/u).optional()}).strict();
const digestToken = (token: string) => createHash("sha256").update(token).digest("hex");
function syntheticOnly() { if(process.env.JOBGUARD_ENV!=="synthetic_demo")throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED"); }
/**
 * CW-46: for helpers that run only after authenticatePracticeSession admitted the session (which checks the pilot
 * database marker and the linked session). Rehearsal, or the V2 pilot.
 */
function practiceEnvOnly() { if(process.env.JOBGUARD_ENV!=="synthetic_demo"&&v2FeatureMode(process.env)!=="pilot")throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED"); }
/**
 * CW-46: a practice session is read in rehearsal (synthetic_demo), and in the V2 pilot only on a pilot-marked database
 * (requireV2Features) and only for a linked session, the one a real pilot identity enters through linked practice.
 * Anonymous practice sessions are never issued in pilot (issuePracticeSession stays synthetic only).
 */
async function practiceMode(pool: Pool): Promise<"rehearsal" | "pilot"> {
 if(process.env.JOBGUARD_ENV==="synthetic_demo")return "rehearsal";
 if(v2FeatureMode(process.env)==="pilot")return requireV2Features(pool,"open");
 throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
}
export async function issuePracticeSession(pool: Pool): Promise<string> {
 syntheticOnly(); const token=randomUUID();
 await pool.query("SELECT app.issue_practice_session($1)",[digestToken(token)]); return token;
}
export async function authenticatePracticeSession(pool: Pool, token: string | undefined, requestedTenantId?: string) {
 const mode=await practiceMode(pool); const parsed=practiceSessionV1.safeParse(token);
 if(!parsed.success)throw new PracticeAccessError("UNAUTHENTICATED");
 const presented=digestToken(parsed.data);
 if(mode==="pilot"){
  // A linked session whose real membership may use the pilot (2343's own answer, readable since 2347).
  const {rows:[linked]}=await pool.query<{linked:unknown}>("SELECT app.is_linked_practice_session($1) AND app.v2_pilot_linked_credential_allowed($1) AS linked",[presented]);
  if(linked?.linked!==true)throw new PracticeAccessError("UNAUTHENTICATED");
 }
 let result;
 try { result=await pool.query(requestedTenantId?"SELECT p.*, app.practice_owner_digest($1,$2) owner_digest FROM app.authenticate_practice_session($1,$2) p":"SELECT p.*, app.practice_owner_digest($1) owner_digest FROM app.authenticate_practice_session($1) p",requestedTenantId?[presented,requestedTenantId]:[presented]); } catch (error) {
  if ((error as {code?:string}).code==="28000")throw new PracticeAccessError("UNAUTHENTICATED");
  if ((error as {code?:string}).code!=="42883" ||
   !(error instanceof Error && error.message.startsWith("function app.practice_owner_digest(")))throw error;
  // Retain the supported pre-0942 anonymous upgrade path.
  result=await pool.query(requestedTenantId?"SELECT * FROM app.authenticate_practice_session($1,$2)":"SELECT * FROM app.authenticate_practice_session($1)",requestedTenantId?[presented,requestedTenantId]:[presented]);
 }
 const row=result.rows[0];
 if(!row)throw new PracticeAccessError("UNAUTHENTICATED"); const principal=principalV1.parse(row);
 const context=verifiedTenantContextFromMembership({tenantId:principal.tenant_id,membershipId:principal.membership_id,identityUserId:principal.identity_user_id} as AuthenticatedMembership, {kind:"practice",credential:presented});
 const digest = principal.owner_digest ?? presented;
 return {context,digest,membershipId:principal.membership_id,identityUserId:principal.identity_user_id};
}

/**
 * Controlled adoption routines create an unowned imported job; 0094
 * prohibits assigning ownership later. An adopted job inherits its source's owner via
 * the immutable v3 import record, or v1's succeeded command receipt and frozen parties.
 * No first-touch claim or mutation of job ownership is permitted. UNION handles
 * repeated imports without duplicating identities or following cycles forever.
 * Each step goes forward from a job the firm owns to what was imported from it. Going back from every imported job in the
 * shared practice tenant ran the firm lock on every firm's imports, on every page. OFFSET 0 keeps each step one lookup.
 */
export function practiceOwnedJobsSql(digestParameter: "$2" | "$3" = "$3") {
 return `WITH RECURSIVE practice_owned_job AS (
  SELECT id FROM app.job WHERE tenant_id=$1 AND practice_session_digest=${digestParameter}
  UNION
  SELECT j.id FROM practice_owned_job source
  CROSS JOIN LATERAL (
   SELECT iv.job_id AS id FROM (SELECT * FROM app.job_import_v3 one WHERE one.tenant_id=$1 AND one.source_job_id=source.id OFFSET 0) iv
   UNION ALL
   SELECT b.job_id FROM (SELECT * FROM app.job_party_binding one WHERE one.tenant_id=$1 AND one.job_id=source.id OFFSET 0) origin
   CROSS JOIN LATERAL (SELECT * FROM app.job_party_binding one WHERE one.tenant_id=$1 AND one.customer_id=origin.customer_id AND one.customer_revision_id=origin.customer_revision_id
    AND one.site_revision_id=origin.site_revision_id AND one.paying_party_revision_id=origin.paying_party_revision_id OFFSET 0) imported
   CROSS JOIN LATERAL (SELECT * FROM app.imported_job_baseline one WHERE one.tenant_id=$1 AND one.job_id=imported.job_id AND one.party_binding_id=imported.id OFFSET 0) b
   WHERE NOT EXISTS (SELECT 1 FROM app.job_import_v3 iv WHERE iv.tenant_id=b.tenant_id AND iv.job_id=b.job_id OFFSET 0)
    AND EXISTS (SELECT 1 FROM app.command_receipt rv
     WHERE rv.tenant_id=$1 AND rv.command_type='job.adopt_in_flight' AND rv.status='succeeded'
      AND rv.semantic_key='import:'||b.job_id::text AND rv.result->>'jobId'=b.job_id::text
      AND rv.result->>'sourceJobId'=source.id::text OFFSET 0)
  ) found
  CROSS JOIN LATERAL (SELECT * FROM app.job one WHERE one.tenant_id=$1 AND one.id=found.id OFFSET 0) j
  WHERE j.provenance='imported' AND j.practice_session_digest IS NULL
 )`;
}
/** Immutable job ownership is checked before any projection, command or replay. */
export async function authorizePracticeJob(pool: Pool, token: string | undefined, id: unknown, kind: "job" | "case" | "decision" = "job") {
 const auth=await authenticatePracticeSession(pool,token);
 if(!z.string().uuid().safeParse(id).success)throw new PracticeAccessError("NOT_FOUND");
 // A short tenant transaction solely reads immutable ownership. No business lock,
 // audit allocation or action can precede this check. No existence is disclosed.
 const sql=practiceOwnedJobsSql()+(kind==="case"?" SELECT j.id FROM practice_owned_job j JOIN app.recovery_case c ON c.tenant_id=$1 AND c.job_id=j.id WHERE c.id=$2":kind==="decision"?" SELECT j.id FROM practice_owned_job j JOIN app.job_finding f ON f.tenant_id=$1 AND f.job_id=j.id WHERE f.decision_id=$2":" SELECT id FROM practice_owned_job WHERE id=$2");
 const found=await withTenant(pool,auth.context,async db=>(await db.$client.query(sql,[auth.context.tenantId,id,auth.digest])).rows[0]);
 if(!found)throw new PracticeAccessError("NOT_FOUND"); return auth;
}

/**
 * Adapter for repositories that use withTenant's promise-based connect/query
 * contract. Install the authenticated digest after session binding, before
 * any business SQL. Transaction-local state rolls back/commits with that work;
 * the original pool and non-practice repositories are unchanged.
 * This is an application trust boundary, not protection from stolen DB credentials.
 */
export function practiceMaterialPool(pool: Pool, digest: string): Pool {
 practiceEnvOnly();
 if(!/^[0-9a-f]{64}$/u.test(digest))throw new PracticeAccessError("UNAUTHENTICATED");
 return new Proxy(pool, {
  get(target,key) {
   if(key==="connect")return async()=>{
    const client=await target.connect();
    return new Proxy(client,{
     get(connection,property) {
      if(property==="query")return async(sql:string,values?:unknown[])=>{
       // Only withTenant's exact tenant setup installs the digest, after binding.
       if(sql==="SELECT set_config('app.tenant_id', $1, true)")await connection.query("SELECT set_config('app.practice_material_digest', $1, true)",[digest]);
       return connection.query(sql,values);
      };
      const value=Reflect.get(connection,property);
      return typeof value==="function"?value.bind(connection):value;
     },
    });
   };
   const value=Reflect.get(target,key);
   return typeof value==="function"?value.bind(target):value;
  },
 });
}
