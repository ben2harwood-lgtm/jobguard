import { ApiConflictResponse, ApiCreatedResponse } from "@nestjs/swagger";
import { practiceCookie } from "../practice-access.js";
import { Headers, Body, Controller, Get, HttpException, Param, Post } from "@nestjs/common";
import { Pool } from "pg";
import { proofApplicationFor } from "./select-proof-application.js";
import { V2ProofError } from "./v2-proof.application.js";
// V2-AUTH-1: V2's refusals are typed 409s here, as on the Next route. The global guard has already checked
// a linked practice session's exact browser pairing on the local V2 stack.
const v2Refusal = (error: unknown) => {
  if (error instanceof V2ProofError) throw new HttpException({ code: error.code, message: error.message }, 409);
  throw error;
};
@Controller("jobs/:id/proof")export class ProofController{constructor(private pool:Pool){}@Get()get(@Param("id")id:string,@Headers("cookie")cookie?:string){return proofApplicationFor(this.pool,practiceCookie(cookie)).get(id).catch(v2Refusal)}@Post()@ApiCreatedResponse({description:""})@ApiConflictResponse({description:"JOB_NOT_LIVE: only live jobs accept watchdog inputs. IDEMPOTENCY_CONFLICT: command identity was reused with a different request, including saved-response and legacy replays. V2_PROOF_ACTION_UNAVAILABLE / V2_PROOF_STATEMENT_UNAVAILABLE: the local V2 stack refuses a proof action V2 does not offer.",schema:{type:"object",required:["code"],properties:{code:{type:"string",enum:["JOB_NOT_LIVE","IDEMPOTENCY_CONFLICT","V2_PROOF_ACTION_UNAVAILABLE","V2_PROOF_STATEMENT_UNAVAILABLE"]}}}})post(@Param("id")id:string,@Body()body:unknown,@Headers("cookie")cookie?:string){return proofApplicationFor(this.pool,practiceCookie(cookie)).command(id,body).catch(v2Refusal)}}
