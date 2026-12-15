import { lp5Policies } from "./lp5-catalog-fixture.js";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { MIGRATION_URLS,migrate } from "../src/migrate.js";
import { FinalAccountLockRepository } from "../src/final-account-lock-repository.js";
import { seedEvidencePackFixture } from "./evidence-pack-fixture.js";
import { installLegacySyntheticPartyFixtures } from "./pool-test-utils.js";
import { createWorkFixture,closeWorkFixture,seedWorkJob,prepareWorkAccount,insertPhoto,workTenant,CH4_HASH,type WorkFixture } from "./job-work-state-fixtures.js";
import { applyUpgradeProofs, loadMigrationProofs } from "./migration-proof-loader.js";

/* An upgrade proof proves ITS OWN migration only: install everything before N, snapshot, apply N alone, compare; then apply everything after N and require success twice. Compare existing rows by named pre-existing columns after all migrations. Never assert that later migrations add no column or replace no function; the fingerprinted-table guard owns 'may never gain a column'. */
const own="0144_job_work_state.sql";
const tables=["job","quote_document_version","quote_acceptance","evidence_upload","evidence_object","stage_completion","supplier_document","supplier_document_version","extra_origin","final_account_lock","customer_invoice","command_receipt","audit_event"];
const ident=(v:string)=>`"${v.replaceAll('"','""')}"`;
type Snapshot={columns:{name:string;type:string}[];keys:string[];ids:string[];bytes:string[]};
async function columns(db:Pick<PoolClient,"query">,table:string){return (await db.query("SELECT attname name,format_type(atttypid,atttypmod) type FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum",[`app.${table}`])).rows as Snapshot["columns"]}
async function bytes(db:Pick<PoolClient,"query">,table:string,s:Snapshot){
 return (await db.query(`SELECT row_to_json(t)::text bytes FROM (SELECT ${s.columns.map(c=>ident(c.name)).join(",")} FROM app.${ident(table)} r WHERE (SELECT row_to_json(k)::text FROM (SELECT ${s.keys.map(ident).join(",")}) k)=ANY($1::text[])) t ORDER BY row_to_json(t)::text COLLATE "C"`,[s.ids])).rows.map(r=>r.bytes as string);
}
async function snapshot(db:Pick<PoolClient,"query">){const result:Record<string,Snapshot>={};for(const table of tables){
 const names=await columns(db,table),keys=(await db.query("SELECT a.attname FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ordinal) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE i.indrelid=$1::regclass AND i.indisprimary ORDER BY k.ordinal",[`app.${table}`])).rows.map(r=>r.attname as string);
 expect(keys.length).toBeGreaterThan(0);const ids=(await db.query(`SELECT row_to_json(k)::text id FROM (SELECT ${keys.map(ident).join(",")} FROM app.${ident(table)}) k ORDER BY row_to_json(k)::text COLLATE "C"`)).rows.map(r=>r.id as string);
 expect(ids.length,`${table}: at least one pre-existing row`).toBeGreaterThan(0);const s={columns:names,keys,ids,bytes:[] as string[]};s.bytes=await bytes(db,table,s);result[table]=s;
 }return result;}
async function compare(db:Pick<PoolClient,"query">,before:Record<string,Snapshot>){for(const [table,s]of Object.entries(before)){
 expect((await columns(db,table)).filter(c=>s.columns.some(old=>old.name===c.name)),`${table} column names and full types`).toEqual(s.columns);
 expect(await bytes(db,table,s),`${table} canonical original-row bytes and identities`).toEqual(s.bytes);
}}
async function grants(db:Pick<PoolClient,"query">){return (await db.query(`SELECT 'table:'||n.nspname||'.'||c.relname name,c.relacl::text acl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('app','identity','control_plane')
 UNION ALL SELECT 'function:'||p.oid::regprocedure::text,p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('app','identity','control_plane')
 UNION ALL SELECT 'column:'||n.nspname||'.'||c.relname||'.'||a.attname,a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('app','identity','control_plane') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1`)).rows;}
// Cast catalog name[] to text[] so pg returns the roles as an array in every comparator.
async function policies(db:Pick<PoolClient,"query">){return (await db.query("SELECT schemaname||'.'||tablename||'.'||policyname name,permissive,roles::text[] roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='app' ORDER BY 1")).rows;}
describe("CH-4 own-migration upgrade",()=>{
 let f:WorkFixture;beforeAll(async()=>{f=await createWorkFixture(false)},60000);afterAll(async()=>closeWorkFixture(f));
 it("CH4-A24 own migration preserves original rows/types/PK identities/grants; later migrations twice; comparator controls",async()=>{
  const n=MIGRATION_URLS.findIndex(u=>u.pathname.endsWith(own));expect(n).toBeGreaterThan(0);
  await f.admin.query("CREATE TABLE public.jobguard_schema_migration(migration_name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT clock_timestamp())");
  for(const url of MIGRATION_URLS.slice(0,n)){await f.admin.query(await readFile(url,"utf8"));await f.admin.query("INSERT INTO public.jobguard_schema_migration(migration_name) VALUES($1)",[url.pathname.split("/").at(-1)])}
  await installLegacySyntheticPartyFixtures(f.admin);await seedEvidencePackFixture(f.admin,{withVariation:true});
  const a=await seedWorkJob(f),account=await prepareWorkAccount(f,a),repo=new FinalAccountLockRepository(f.runtime);
  const evidenceId=await insertPhoto(f,a),linkId=randomUUID(),stageId=randomUUID(),proofCommandId=randomUUID();
  await workTenant(f.runtime,a.tenantId,async db=>{
   await db.query("INSERT INTO app.command_receipt(tenant_id,command_id,command_type,semantic_key,request_hash,status,actor_membership_id) VALUES($1,$2,'proof.complete',$2::uuid::text,$3,'processing',$4)",[a.tenantId,proofCommandId,CH4_HASH,a.actorId]);
   await db.query("INSERT INTO app.evidence_link(id,tenant_id,evidence_id,job_id,scope_item_id,required_evidence_type) VALUES($1,$2,$3,$4,$5,'pre_cover_photo')",[linkId,a.tenantId,evidenceId,a.jobId,a.scopeId]);
   await db.query("INSERT INTO app.stage_completion(id,tenant_id,job_id,scope_item_id,stage,evidence_link_id,command_id) VALUES($1,$2,$3,$4,'fixture-stage',$5,$6)",[stageId,a.tenantId,a.jobId,a.scopeId,linkId,proofCommandId]);
  });
  await repo.acceptTerms(a.context,{actorMembershipId:a.actorId,commandId:randomUUID(),termsVersion:"synthetic_final_check_terms.v1"});
  await repo.disposition(a.context,{jobId:a.jobId,actorMembershipId:a.actorId,commandId:randomUUID(),scopeItemId:a.scopeId,disposition:"done"});
  await repo.lock(a.context,{jobId:a.jobId,actorMembershipId:a.actorId,commandId:randomUUID(),finalAccountRevisionId:account.revisionId,expectedRevision:1,declarationVersion:"final_account_declaration.v1"});
  await f.admin.query("CREATE FUNCTION app.ch4_upgrade_control() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
  const before=await snapshot(f.admin),acl=await grants(f.admin),originalPolicies=await policies(f.admin);
  await f.admin.query(await readFile(MIGRATION_URLS[n]!,"utf8"));await f.admin.query("INSERT INTO public.jobguard_schema_migration(migration_name) VALUES($1)",[own]);
  await compare(f.admin,before);const names=new Set(acl.map(r=>r.name));expect((await grants(f.admin)).filter(r=>names.has(r.name))).toEqual(acl);
  const policyNames=new Set(originalPolicies.map(r=>r.name));
  expect((await policies(f.admin)).filter(r=>policyNames.has(r.name))).toEqual(originalPolicies);
  const oldPolicyTables=new Set(originalPolicies.map(r=>r.name.split('.').slice(0,2).join('.')));
  const compareOldPolicies=async(db:Pick<PoolClient,"query">,expected=originalPolicies)=>{
   const byName=(a:typeof originalPolicies[number],b:typeof originalPolicies[number])=>a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
   expect((await policies(db)).filter(r=>oldPolicyTables.has(r.name.split('.').slice(0,2).join('.'))).sort(byName)).toEqual([...expected].sort(byName));
  };
  await compareOldPolicies(f.admin);
  const reader=await f.admin.connect();try{
   await reader.query("BEGIN");await reader.query("SET LOCAL ROLE jobguard_migration");
   await reader.query("SELECT set_config('app.tenant_id',$1,true)",[a.tenantId]);
   expect((await reader.query("SELECT id FROM app.stage_completion")).rows).toEqual([]);
   // Rolled-back widening control: preserve r7's positive policy/visibility
   // checks as proof of exactly the forbidden permission delta, and prove the
   // production comparator rejects it. The migration itself adds no policy.
   await reader.query("CREATE POLICY ch4_stage_source_read ON app.stage_completion FOR SELECT TO jobguard_migration USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)");
   expect((await policies(reader)).find(r=>r.name==='app.stage_completion.ch4_stage_source_read')).toMatchObject({roles:['jobguard_migration'],cmd:'SELECT',with_check:null});
   await expect(compareOldPolicies(reader)).rejects.toThrow();
   await reader.query("SELECT set_config('app.tenant_id','',true)");expect((await reader.query("SELECT id FROM app.stage_completion")).rows).toEqual([]);
   await reader.query("SELECT set_config('app.tenant_id',$1,true)",[randomUUID()]);expect((await reader.query("SELECT id FROM app.stage_completion")).rows).toEqual([]);
   await reader.query("SELECT set_config('app.tenant_id',$1,true)",[a.tenantId]);expect((await reader.query("SELECT id FROM app.stage_completion")).rows).toEqual([{id:stageId}]);
  }finally{await reader.query("ROLLBACK");reader.release()}
  // Reviewed 0209 additions on exactly these six pre-0144 policy tables.
  const meterSourcePolicies=["final_account_lock","job","job_activation","job_activation_terms","job_party_binding","membership"].map(table=>({
   name:`app.${table}.meter_lifecycle_source_read`,permissive:"PERMISSIVE",roles:["jobguard_meter_owner"],cmd:"SELECT",
   qual:"(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)",with_check:null,
  }));
  const customerStagePolicies=["stage_completion","evidence_link","stage_review_event","evidence_invalidation"]
   .filter(table=>oldPolicyTables.has(`app.${table}`)).map(table=>({
    name:`app.${table}.customer_stage_source`,permissive:"PERMISSIVE",roles:["jobguard_migration"],cmd:"SELECT",
    qual:"((tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) AND (current_setting('app.customer_stage_read'::text, true) = 'on'::text))",with_check:null,
   }));
  // 0735 adds exactly one restrictive per-firm read policy on final_check_terms_acceptance.
  const perFirmPolicies=oldPolicyTables.has("app.final_check_terms_acceptance")?[{
   name:"app.final_check_terms_acceptance.firm_read",permissive:"RESTRICTIVE",roles:["jobguard_runtime"],cmd:"SELECT",
   qual:"((tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) AND\nCASE\n    WHEN (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid) THEN ((practice_session_digest)::text = app.final_check_request_scope(tenant_id))\n    ELSE (practice_session_digest IS NULL)\nEND)",with_check:null,
  }]:[];
  // 0734 adds the same shape of flag-gated owner read for the proof guards.
  if(oldPolicyTables.has("app.synthetic_evidence_original"))customerStagePolicies.push({
   name:"app.synthetic_evidence_original.job_proof_source_read",permissive:"PERMISSIVE",roles:["jobguard_migration"],cmd:"SELECT",
   qual:"((tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) AND (current_setting('app.job_proof_source_read'::text, true) = 'on'::text))",with_check:null,
  });
  const workerPolicies=oldPolicyTables.has("app.sandbox_run_event")?[{
   name:"app.sandbox_run_event.worker_recovery_archived_run",permissive:"PERMISSIVE",roles:["jobguard_migration"],cmd:"SELECT",
   qual:"(((kind)::text = 'archived'::text) AND (tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) AND (current_setting('app.job_proof_source_read'::text, true) = 'on'::text) AND pg_has_role(SESSION_USER, 'jobguard_worker'::name, 'USAGE'::text))",with_check:null,
  }]:[];
  const predecessorPolicies=[...originalPolicies,...meterSourcePolicies,...customerStagePolicies,...perFirmPolicies,...workerPolicies,...lp5Policies().filter(policy=>oldPolicyTables.has(policy.name.split(".").slice(0,2).join("."))),{
   ...originalPolicies.find(policy=>policy.name==="app.audit_event.tenant_isolation")!,
   name:"app.audit_event.lp4_audit_writer",roles:["jobguard_audit_writer"],
  }];
  const policyProofs=loadMigrationProofs().proofs
   .filter(proof=>["0765_lp11_bound_tenant_rls.sql","0768_lp12_narrow_owners.sql","0777_pilot_final_check.sql","0778_pilot_commercial_email.sql","0781_variation_revision_photo.sql","0786_extra_commercial_reads.sql","0787_extra_entitlement_decision.sql","0796_extra_withdraw_request.sql","0798_operative_site_session.sql"].includes(proof.migration))
   .map(proof=>({...proof,upgrade:proof.upgrade.filter(change=>change.section==="policies"
    && oldPolicyTables.has(`${(change.after??change.before)!.schemaname}.${(change.after??change.before)!.tablename}`))}));
  const records=predecessorPolicies.map(({name,roles,...row})=>{
   const [schemaname,tablename,policyname]=name.split(".");
   return {schemaname,tablename,policyname,roles:`{${roles.join(",")}}`,...row};
  });
  const projected=applyUpgradeProofs({rows:{},routines:[],relations:[],policies:records},
   policyProofs,{}).policies;
  const expectedPolicies=projected.map(({schemaname,tablename,policyname,roles,...row})=>({
   name:`${schemaname}.${tablename}.${policyname}`,roles:roles.slice(1,-1).split(","),...row,
  }));
  await migrate(f.admin);await migrate(f.admin);await compare(f.admin,before);await compareOldPolicies(f.admin,expectedPolicies);
  for(const mutation of ["UPDATE app.evidence_object SET server_received_at=server_received_at+interval '1 microsecond'","ALTER TABLE app.job ALTER COLUMN title TYPE text"]){
   const db=await f.admin.connect();try{await db.query("BEGIN");await db.query("SET LOCAL session_replication_role='replica'");await db.query(mutation);await expect(compare(db,before)).rejects.toThrow()}finally{await db.query("ROLLBACK");db.release()}
  }
  const db=await f.admin.connect();try{
   await db.query("BEGIN");await db.query("ALTER TABLE app.job ADD COLUMN ch4_later_nullable text");await db.query("CREATE OR REPLACE FUNCTION app.ch4_upgrade_control() RETURNS integer LANGUAGE sql AS 'SELECT 2'");await compare(db,before);
   await db.query("INSERT INTO app.job(id,tenant_id,title) VALUES($1,$2,'Fictional later row')",[randomUUID(),a.tenantId]);await compare(db,before);
  }finally{await db.query("ROLLBACK");db.release()}
  expect((await f.admin.query("SELECT count(*)::int n FROM app.job_work_state_event")).rows[0].n).toBe(0);
  // Exercise new admission on the upgraded schema, after every preservation
  // check: final_account_lock has no status field; only its check table does.
  const b=await seedWorkJob(f),newAccount=await prepareWorkAccount(f,b);
  await repo.acceptTerms(b.context,{actorMembershipId:b.actorId,commandId:randomUUID(),termsVersion:"synthetic_final_check_terms.v1"});
  await repo.disposition(b.context,{jobId:b.jobId,actorMembershipId:b.actorId,commandId:randomUUID(),scopeItemId:b.scopeId,disposition:"done"});
  await repo.lock(b.context,{jobId:b.jobId,actorMembershipId:b.actorId,commandId:randomUUID(),finalAccountRevisionId:newAccount.revisionId,expectedRevision:1,declarationVersion:"final_account_declaration.v1"});
  expect((await f.admin.query("SELECT count(*)::int n FROM app.final_account_lock WHERE tenant_id=$1 AND job_id=$2",[b.tenantId,b.jobId])).rows).toEqual([{n:1}]);
 });
});
