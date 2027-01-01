import type { Pool } from "pg";
import { FinalCheckRepository } from "@jobguard/db";
import { FINAL_CHECK_EMPTY_TEXT,FINAL_CHECK_RUNNING_TEXT,FinalCheckError,parseFinalCheckDisposition } from "@jobguard/core";
import { z } from "zod";
import { PracticeAccess } from "./practice-access.js";
const finalCheckRunRequestV1=z.object({version:z.literal("final-check-run.request.v1")}).strict();
/** Authenticate the exact job before parsing any subject-bearing payload. Detector imports stay worker-only. */
export class FinalCheckApplication{
 private readonly access:PracticeAccess;private readonly repo:FinalCheckRepository;
 constructor(pool:Pool,sessionId?:string,access?:PracticeAccess){this.access=access??new PracticeAccess(pool,sessionId);this.repo=new FinalCheckRepository(pool);}
 async get(jobId:string){const auth=await this.access.job(jobId);const view=await this.repo.read(auth.context,jobId,auth.digest);
  // PILOT-PROOF: a completed run that couldn't read a builder-added proof file never says it found nothing.
  // Outside review A7.4: confirmed none, confirmed some, or unknown. In pilot an unknown count (no run, no saved binding,
  // no reader) never shows the found-nothing message; outside pilot no builder can add a proof file, so it stays none.
  const counted=view.state==="completed"&&view.runId!==undefined?await this.repo.notRead(auth.context,jobId,view.runId):null;
  const unknown=view.state==="completed"&&counted===null&&process.env.JOBGUARD_ENV==="pilot_no_charge";
  const notRead=unknown?null:counted??0;
  return {...view,...(notRead!==null&&notRead>0?{notRead}:{}),...(unknown?{notReadUnknown:true as const}:{}),message:view.state==="completed"?(view.items.length===0&&notRead===0?FINAL_CHECK_EMPTY_TEXT:null):view.state==="pending"?FINAL_CHECK_RUNNING_TEXT:null};}
 async disposition(jobId:string,raw:unknown){const auth=await this.access.job(jobId);const command=parseFinalCheckDisposition(raw);return this.repo.disposition(auth.context,jobId,auth.digest,command);}
 async confirmCatch(jobId:string,raw:unknown){const auth=await this.access.job(jobId);return this.repo.confirmCatch(auth.context,jobId,auth.digest,raw);}
 async requestRun(jobId:string,raw:unknown){const auth=await this.access.job(jobId);if(!finalCheckRunRequestV1.safeParse(raw).success)throw new FinalCheckError("INVALID_FINAL_CHECK_INPUT");return this.repo.requestRun(auth.context,jobId,auth.digest);}
 async disputes(jobId:string){const auth=await this.access.job(jobId);return this.repo.disputes(auth.context,jobId,auth.digest);}
}
/** One HTTP mapping for Nest and Next: forbidden 403, conflicts 409, everything else typed 400. */
export function finalCheckFailure(error:unknown):{status:number;body:{code:string}}|null{
 if(!(error instanceof FinalCheckError))return null;
 return {status:error.code==="FINAL_CHECK_FORBIDDEN"?403:/CONFLICT|STALE|JOB_WORK_CLOSED/u.test(error.code)?409:400,body:{code:error.code}};
}
