import { afterEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { DEMO_TENANT_ID, DEMO_MEMBERSHIP_ID, DEMO_IDENTITY_USER_ID, FinalCheckRepository, practiceOwnedJobsSql } from "@jobguard/db";
import { FINAL_CHECK_EMPTY_TEXT, FinalCheckError } from "@jobguard/core";
import { FinalCheckApplication, finalCheckFailure } from "./final-check.application.js";
import { PracticeAccess } from "./practice-access.js";
const id="18000000-0000-4000-8000-000000000002",session="18000000-0000-4000-8000-000000000001";
function fixture(owns=true){vi.stubEnv("JOBGUARD_ENV","synthetic_demo");const query=vi.fn(async(sql:string)=>({rows:sql==="SELECT app.current_actor() actor, app.current_tenant() tenant"?[{actor:DEMO_MEMBERSHIP_ID,tenant:DEMO_TENANT_ID}]:sql.includes("authenticate_practice_session")?[{tenant_id:DEMO_TENANT_ID,membership_id:DEMO_MEMBERSHIP_ID,identity_user_id:DEMO_IDENTITY_USER_ID}]:sql.startsWith(practiceOwnedJobsSql())&&owns?[{id}]:[]}));return {query,app:new FinalCheckApplication({query,connect:async()=>({query,release:vi.fn()})} as unknown as Pool,session)};}
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
it("SV5-21 SV5-30 authorizes before command parsing or hidden subject lookup",async()=>{
 const f=fixture(false),spy=vi.spyOn(FinalCheckRepository.prototype,"disposition");
 await expect(f.app.disposition(id,{actor:id,signalId:id})).rejects.toMatchObject({code:"NOT_FOUND"});expect(spy).not.toHaveBeenCalled();
});
it("SV5-24 pre-lock read returns fixed unlocked state through controlled projection",async()=>{
 const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"unlocked",items:[]});
 expect(await f.app.get(id)).toEqual({state:"unlocked",items:[],message:null});
});
it("SV5-04 zero completed result gives the exact server message",async()=>{
 const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"completed",items:[]});
 expect((await f.app.get(id)).message).toBe(FINAL_CHECK_EMPTY_TEXT);
});
it("PILOT-PROOF a completed run with an unread proof file never says it found nothing",async()=>{
 const f=fixture(),run="18000000-0000-4000-8000-000000000009";vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"completed",lockId:id,runId:run,items:[]});
 const notRead=vi.spyOn(FinalCheckRepository.prototype,"notRead").mockResolvedValue(1);
 const view=await f.app.get(id);
 expect(notRead).toHaveBeenCalledWith(expect.anything(),id,run);expect(view.message).toBeNull();expect(view).toMatchObject({notRead:1});
});
it("PILOT-PROOF a completed run that read every source keeps the exact zero-result message",async()=>{
 const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"completed",lockId:id,runId:"18000000-0000-4000-8000-000000000009",items:[]});
 vi.spyOn(FinalCheckRepository.prototype,"notRead").mockResolvedValue(0);
 const view=await f.app.get(id);expect(view.message).toBe(FINAL_CHECK_EMPTY_TEXT);expect(view).not.toHaveProperty("notRead");
});
it("outside review A7.4: in pilot an unknown unread count (no reader answer, or no run) never says it found nothing",async()=>{
 const run="18000000-0000-4000-8000-000000000009";
 for(const [runId,count] of [[run,null],[undefined,0]] as const){
  const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"completed",lockId:id,...(runId?{runId}:{}),items:[]});
  vi.spyOn(FinalCheckRepository.prototype,"notRead").mockResolvedValue(count);
  // Sign-in is checked by the fixture in practice mode; only the pilot setting changes what the count means.
  vi.spyOn(PracticeAccess.prototype,"job").mockResolvedValue({context:{tenantId:DEMO_TENANT_ID},digest:"a".repeat(64)} as never);
  vi.stubEnv("JOBGUARD_ENV","pilot_no_charge");vi.stubEnv("JOBGUARD_LOCAL_V2","1");
  const view=await f.app.get(id);
  expect(view.message,`run ${runId}`).toBeNull();expect(view).toMatchObject({notReadUnknown:true});expect(view).not.toHaveProperty("notRead");
  vi.restoreAllMocks();vi.unstubAllEnvs();
 }
 // Outside pilot no builder can add a proof file, so a missing reader still means none.
 const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state:"completed",lockId:id,runId:run,items:[]});
 vi.spyOn(FinalCheckRepository.prototype,"notRead").mockResolvedValue(null);
 const view=await f.app.get(id);expect(view.message).toBe(FINAL_CHECK_EMPTY_TEXT);expect(view).not.toHaveProperty("notReadUnknown");
});
it("SV5-30 strict disposition refuses client authority after access",async()=>{
 const f=fixture(),spy=vi.spyOn(FinalCheckRepository.prototype,"disposition");
 await expect(f.app.disposition(id,{version:"final-check.disposition.v1",tenantId:DEMO_TENANT_ID})).rejects.toMatchObject({code:"INVALID_FINAL_CHECK_INPUT"});expect(spy).not.toHaveBeenCalled();
});

it("closed-job rerun preserves the named refusal through HTTP",()=>{expect(finalCheckFailure(new FinalCheckError("JOB_WORK_CLOSED"))).toEqual({status:409,body:{code:"JOB_WORK_CLOSED"}});});

it.each([['pending', "Running Complete Works' final check"], ['failed', null]] as const)("saved %s state has an agreeing message", async (state, message) => {
 const f=fixture();vi.spyOn(FinalCheckRepository.prototype,"read").mockResolvedValue({state,items:[]});
 expect((await f.app.get(id)).message).toBe(message);
});
