import { PracticeAccess } from "../practice-access.js";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { CAPTURE_PROMPT_VERSION, CAPTURE_SCHEMA_VERSION, bareAmountAsk, captureRequestV1, unconfirmedBareRows } from "@jobguard/core";
import { CaptureFixtureError,SQ_AIREAD_PROMPT_VERSION,extractCaptureFixture,PINNED_CAPTURE_MODEL,readSpokenJob,understoodLabels } from "@jobguard/ai";
import { AiSpendLedger,CaptureRepository,PracticeJobError,PracticeJobRepository,practiceJobCredentialDigest,CommandError,ConfirmProposalReview,DiscardDraftJob,DEMO_MEMBERSHIP_ID,DEMO_TENANT_ID,ProposalReviewRepository,UserCommandDispatcher,reviewContentHash} from "@jobguard/db";
import { crossCheckCapture } from "./cross-check-live.js";
import { SQ_AIREAD_MODEL, aiReadCapture } from "./ai-read-live.js";
import { captureJobStatusV1,discardDraftCommandV1,reviewConfirmCommandV1,reviewSaveCommandV1,type CaptureWorkspaceResponse } from "./contracts.js";

/* Third desktop review P2-8: SQ-F made trades.v1 the template for new plans, and it stages Tiling and Decorating, so the
 * trade Reader A understood is kept (V2-SQ-C had turned both into "Other" until then). */
/** V2-SQ-D: the room and whole-job prices Reader A kept under the money rule, as typed data with their cited words. */
/** Q134: unsure figure spans from hosted speech go to the capture reader; with none, the call is exactly today's. */
export function unsureOption(source:{kind:string;unsureSpans?:{start:number;end:number}[]|undefined}):{unsure:{start:number;end:number}[]}|undefined{return source.kind==="text"&&source.unsureSpans?.length?{unsure:source.unsureSpans}:undefined}
export function saidPrices(sourceId:string,text:string,read?:ReturnType<typeof readSpokenJob>|null):{roomPrices:{room:string;pence:number;words:string}[];wholeJobPrice:{pence:number;words:string}|null}{
 /* RT-FIX-21 repair 4 (P3): null is a finished, failed read (no suggestions); only undefined asks for a fresh read. */if(read===null)return{roomPrices:[],wholeJobPrice:null};try{const job=read??readSpokenJob(sourceId,text);const names=new Map(job.areas.map(area=>[area.key,area.name.value]));
  const words=(provenance:{kind:string;span?:{start:number;end:number}})=>provenance.kind==="extracted"&&provenance.span?text.slice(provenance.span.start,provenance.span.end):"";
  return{roomPrices:job.areaPrices.map(price=>({room:names.get(price.areaKey)??"Whole job",pence:price.pence,words:words(price.provenance)})),
   wholeJobPrice:job.wholeJobPrice?{pence:job.wholeJobPrice.pence,words:words(job.wholeJobPrice.provenance)}:null}}
 catch{return{roomPrices:[],wholeJobPrice:null}}
}
export class CaptureApplicationError extends Error{constructor(readonly code:"INVALID_CAPTURE"|"TENANT_FORBIDDEN"|"NOT_FOUND"|"REVIEW_REVISION_CONFLICT"|"REVIEW_INCOMPLETE"|"COMMAND_CONFLICT"|"DISCARD_DRAFT_REFUSED"){super(code)}}
export class CaptureApplication{ private readonly access: PracticeAccess; 
 private captureRepo;private reviewRepo;private dispatcher;
 constructor(private readonly pool:Pool, private readonly sessionId?: string){this.access = new PracticeAccess(pool, sessionId);this.captureRepo=new CaptureRepository(pool);this.reviewRepo=new ProposalReviewRepository(pool);this.dispatcher=new UserCommandDispatcher(pool)}
 async capture(raw:unknown){const practice = await this.access.session();const parsed=captureRequestV1.safeParse(raw);if(!parsed.success)throw new CaptureApplicationError("INVALID_CAPTURE");/* CW-22 review: the guided first job's draft is made and marked as the firm's practice job in one transaction (local V2 only), so a refused mark leaves no ordinary draft. */const practiceJob=raw!==null&&typeof raw==="object"&&(raw as {practiceJob?:unknown}).practiceJob===true;if(practiceJob&&(process.env.JOBGUARD_LOCAL_V2!=="1"||!this.sessionId))throw new PracticeJobError("PRACTICE_JOB_REFUSED");const practiceDigest=practiceJob?practiceJobCredentialDigest(this.sessionId!):undefined;if(parsed.data.requested_tenant_id!==DEMO_TENANT_ID)throw new CaptureApplicationError("TENANT_FORBIDDEN");const request={practiceSessionDigest:practice.digest,captureId:parsed.data.captureId,text:parsed.data.source.text,sourceKind:parsed.data.source.kind,acquisition:parsed.data.source.kind==="browser_local_transcript"?parsed.data.source.acquisition:null,promptVersion:CAPTURE_PROMPT_VERSION,schemaVersion:CAPTURE_SCHEMA_VERSION,model:PINNED_CAPTURE_MODEL};/* RT-FIX-19: an exact retry replays the stored capture before drafting again, so a parser revision never turns it into CAPTURE_ID_REUSED. *//* SQ-AIREAD review P2-5: an AI reading is stored under its own model and prompt, so a retry looks for either record, whether or not the switch is still on. */const aiRequest={...request,promptVersion:SQ_AIREAD_PROMPT_VERSION,model:SQ_AIREAD_MODEL};const findEither=async()=>await this.captureRepo.findExactRetry(practice.context,request)??await this.captureRepo.findExactRetry(practice.context,aiRequest);const marked=async(jobId:string)=>!practiceJob||(await new PracticeJobRepository(this.pool).list(practice.context)).includes(jobId);const replay=await findEither();if(replay){if(!await marked(replay.job_id))throw new PracticeJobError("PRACTICE_JOB_REFUSED");return this.view(replay.job_id)}const read=await extractCaptureFixture(parsed.data.captureId,parsed.data.source.text,parsed.data.fixtureId,unsureOption(parsed.data.source)).catch(error=>{if(error instanceof CaptureFixtureError&&error.code==="INVALID_FIXTURE_SOURCE")throw new CaptureApplicationError("INVALID_CAPTURE");throw error});const spend=()=>{const ledger=new AiSpendLedger(this.pool);return{reserve:(worst:number,cap:number)=>ledger.reserve(practice.context,worst,cap),settle:(day:string,worst:number,actual:number)=>ledger.settle(practice.context,day,worst,actual)}};/* SQ-AIREAD: off by default; when on (practice only), a small model fills the line shape and code keeps only prices the note's own words prove; any failure keeps the rules reader's proposal. */const aiRead=await aiReadCapture(read,parsed.data.captureId,parsed.data.source.text,practice.context.tenantId,spend,unsureOption(parsed.data.source));/* Q131 SQ-XCHK: off by default; when on (practice only), a second reading can only clear prices and add questions, and any failure keeps the reader's proposal. Not run on an AI reading, whose prices are already checked against the note. */const proposal=aiRead.read?aiRead.proposal:await crossCheckCapture(read,parsed.data.source.text,practice.context.tenantId,spend);/* RT-FIX-19 round 5: an overlapping retry can commit the same request between the lookup and this save; replay it. */const stored=aiRead.read?aiRequest:request;let saved;try{saved=await this.captureRepo.persist(practice.context,{...stored,proposal,...(practiceDigest?{practiceJobCredentialDigest:practiceDigest}:{})})}catch(error){if((error as {code?:string}).code==="CAPTURE_ID_REUSED"){const committed=await findEither();if(committed){if(!await marked(committed.job_id))throw new PracticeJobError("PRACTICE_JOB_REFUSED");return this.view(committed.job_id)}}throw error}return this.view(saved.job_id)}
 async view(jobId:string):Promise<CaptureWorkspaceResponse>{const practice = await this.access.job(jobId);const captured=await this.captureRepo.readByJob(practice.context,jobId);if(!captured)throw new CaptureApplicationError("NOT_FOUND");const review=await this.reviewRepo.read(practice.context,jobId);const p=captured.proposal;/* RT-FIX-21 item 12: one reading of the source serves the labels and the said prices. */const read=(()=>{try{return readSpokenJob(captured.capture_id,captured.content_text)}catch{return null}})();return{version:1,environment:"synthetic_demo",captureId:captured.capture_id,jobId,proposalId:captured.id,reviewId:review?.reviewId??randomUUID(),source:{text:captured.content_text,version:1,kind:captured.source_kind??"text",acquisition:captured.acquisition_metadata??null,audioByteLength:captured.audio_byte_length??0},proposal:{title:p.title.value,lines:(()=>{const spans=captured.lines.map((x:any)=>x.proposed_data.description.provenance.kind==="extracted"?x.proposed_data.description.provenance.span:null);/* V2-SQ-C: the room and trade Reader A understood from the same words, by where each line starts. */const labels=(()=>{try{if(!read)throw new Error("unreadable");return understoodLabels(captured.capture_id,captured.content_text,captured.lines.map((x:any,i:number)=>({start:spans[i]?.start??null,description:x.proposed_data.description.value})),read)}catch{/* Labels are an aid: a source Reader A cannot read still opens, as one area. */return captured.lines.map(()=>({room:"Whole job",category:"Other",roomInferred:true}))}})();return captured.lines.map((x:any,i:number)=>{const d=x.proposed_data;const span=spans[i];return{id:x.id,scopeItemId:x.scope_item_id,description:d.description,quantity:d.quantity,unit:d.unit,unitPricePence:d.unitPricePence,room:labels[i]!.room,category:labels[i]!.category,roomInferred:labels[i]!.roomInferred,sourceExcerpt:span?captured.content_text.slice(span.start,span.end):captured.content_text}})})(),questions:p.questions,...(()=>{const said=saidPrices(captured.capture_id,captured.content_text,read);/* RT-FIX-19 round 7: a structured capture keeps its stored title disposition; a later reader never adds a whole-job total its saved questions still ask about. */return /^\s*JOB:/mu.test(captured.content_text)&&!(p as {wholeJobPrice?:unknown}).wholeJobPrice?{...said,wholeJobPrice:null}:said})()},review,status:captureJobStatusV1.parse(captured.status)}}
 async save(jobId:string,raw:unknown){const practice = await this.access.job(jobId);const command=reviewSaveCommandV1.safeParse(raw);if(!command.success||command.data.review.jobId!==jobId)throw new CaptureApplicationError("INVALID_CAPTURE");try{await this.reviewRepo.save(practice.context,command.data.review,command.data.expectedRevision);return this.view(jobId)}catch(e){throw this.map(e)}}
 async confirm(jobId:string,raw:unknown){const practice = await this.access.job(jobId);const command=reviewConfirmCommandV1.safeParse(raw);if(!command.success)throw new CaptureApplicationError("INVALID_CAPTURE");const review=await this.reviewRepo.read(practice.context,jobId);if(!review||review.revision!==command.data.expectedRevision)throw new CaptureApplicationError("REVIEW_REVISION_CONFLICT");/* SQ-29: a pre-filled bare amount the builder did not confirm keeps its row blocked here too, tied to the captured row it was asked about (codex 7635972984). */await this.refuseUnconfirmedBareAmounts(practice.context,jobId,review);const cmd={version:"command.v1" as const,commandId:command.data.commandId,commandType:"confirm_proposal_review",semanticKey:`job:${jobId}:confirm:${review.proposalId}`,actorMembershipId:DEMO_MEMBERSHIP_ID,subjectType:"job",subjectRef:jobId,action:{actionType:"confirm_scope",recipient:null,contentHash:reviewContentHash(review),aggregateRevision:review.revision,amountPence:null,currency:null,policyVersion:"synthetic-uiwire-1",expiresAt:new Date(Date.now()+300000)}};try{await this.dispatcher.dispatch(practice.context,cmd,new ConfirmProposalReview(review));return{...(await this.view(jobId)),status:"quoting" as const}}catch(e){throw this.map(e)}}
 async discard(jobId: string, raw: unknown) {
  const practice = await this.access.job(jobId);
  const command = discardDraftCommandV1.safeParse(raw);
  if (!command.success) throw new CaptureApplicationError("INVALID_CAPTURE");

  const { commandId, expectedRevision } = command.data;
  const subjectRef = jobId.toLowerCase();
  const semanticKey = `job:${subjectRef}:discard`;
  try {
   return await this.dispatcher.dispatch(practice.context, {
    version: "command.v1", commandId, commandType: "job.discard_draft", semanticKey,
    actorMembershipId: practice.membershipId, subjectType: "job", subjectRef,
    action: {
     actionType: "discard_draft", recipient: null,
     contentHash: createHash("sha256").update(`${semanticKey}:${expectedRevision}`).digest("hex"),
     aggregateRevision: expectedRevision, amountPence: null, currency: null,
     policyVersion: "synthetic-uiwire-1", expiresAt: new Date(Date.now() + 300000),
    },
   }, new DiscardDraftJob(practice.context.tenantId));
  } catch (error) {
   const failure = error as { code?: string; message?: string };
   if (failure.code === "40001" && failure.message === "DISCARD_DRAFT_REVISION_CONFLICT") {
    throw new CaptureApplicationError("REVIEW_REVISION_CONFLICT");
   }
   if ((failure.code === "22023" && failure.message === "DISCARD_DRAFT_REFUSED") ||
    (error instanceof CommandError && error.code !== "COMMAND_CONFLICT")) {
    throw new CaptureApplicationError("DISCARD_DRAFT_REFUSED");
   }
   throw this.map(error);
  }
 }
 private async refuseUnconfirmedBareAmounts(context:Parameters<CaptureRepository["readByJob"]>[0],jobId:string,review:{lines:Parameters<typeof unconfirmedBareRows>[0];questions:Parameters<typeof unconfirmedBareRows>[1]}){
  /* Only a review with a bare-amount question needs the captured rows (no extra read on other confirms). */
  if(!review.questions.some(question=>bareAmountAsk(question.question)))return;
  const captured=await this.captureRepo.readByJob(context,jobId);if(!captured)throw new CaptureApplicationError("NOT_FOUND");
  const proposed=captured.lines.map((x:any)=>({scopeItemId:x.scope_item_id as string,description:String(x.proposed_data?.description?.value??""),unitPricePence:(x.proposed_data?.unitPricePence?.value??null) as number|null}));
  if(unconfirmedBareRows(review.lines,review.questions,proposed).length)throw new CaptureApplicationError("REVIEW_INCOMPLETE");
 }
 private map(e:unknown){const code=(e as {code?:string}).code;if(code==="REVIEW_REVISION_CONFLICT"||code==="REVIEW_INCOMPLETE"||code==="COMMAND_CONFLICT")return new CaptureApplicationError(code);throw e}
}
