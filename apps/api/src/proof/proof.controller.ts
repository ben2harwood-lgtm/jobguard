import { ApiConflictResponse, ApiCreatedResponse } from "@nestjs/swagger";
import { practiceCookie } from "../practice-access.js";
import{Headers,Body,Controller,Get,HttpException,Param,Post}from"@nestjs/common";import{Pool}from"pg";import{ProofApplication}from"./proof.application.js";import{V2ProofApplication,V2ProofError}from"./v2-proof.application.js";
// H1 PR-06 (AUTH-1 desktop Codex P2): on the local V2 stack a direct API call goes through the V2 proof path, as the Next
// route does (the application guard has already checked the linked session's browser pairing), never main's legacy
// writes. A V2 refusal is a 409 with its words, as on the Next route. Main's path is unchanged everywhere else.
const v2Refusal=(error:unknown)=>{if(error instanceof V2ProofError)throw new HttpException({code:error.code,message:error.message},409);throw error};
@Controller("jobs/:id/proof")export class ProofController{constructor(private pool:Pool){}
private application(cookie?:string){return process.env.JOBGUARD_LOCAL_V2==="1"?new V2ProofApplication(this.pool,practiceCookie(cookie)):new ProofApplication(this.pool,practiceCookie(cookie))}
@Get()get(@Param("id")id:string,@Headers("cookie")cookie?:string){return this.application(cookie).get(id)}@Post()@ApiCreatedResponse({description:""})@ApiConflictResponse({description:"JOB_NOT_LIVE: only live jobs accept watchdog inputs. IDEMPOTENCY_CONFLICT: command identity was reused with a different request, including saved-response and legacy replays.",schema:{type:"object",required:["code"],properties:{code:{type:"string",enum:["JOB_NOT_LIVE","IDEMPOTENCY_CONFLICT"]}}}})post(@Param("id")id:string,@Body()body:unknown,@Headers("cookie")cookie?:string){return this.application(cookie).command(id,body).catch(v2Refusal)}}
