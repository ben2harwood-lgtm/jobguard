"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { closeOutCommandPath, useV2CloseOut } from "./close-out-route";
import { useWatchdogActive } from "./watchdog-panel";import{useCallback,useEffect,useRef,useState}from"react";
type View={statement?:null|{id:string;includesElectricalWork:boolean;membershipId:string;recordedAt:string};canChange?:boolean;blockage?:string|null;requiredEvidenceType?:string|null;generatedFixture?:"completion-photo"|"electrical-certificate";scopeItemId:string;upload:null|{id:string;state:string;objectVersionId:string|null;evidenceId:string|null;replaceable?:boolean;matchesRequirement?:boolean};completion:null|{id:string;reviewRequired:boolean};mandatoryDecisionCount:number;realExternalActions:number};
type Upload=View["upload"];
/**
 * H1 PR-04/BL-05: which proof controls an upload leaves open. A refused upload, or one past its expiry, can't be checked
 * again, so a new image may be attached. A check that was interrupted (quarantined, still in time) may be run again.
 */
export function proofUploadControls(upload:Upload|undefined){
  if(!upload)return{canAttach:true,canCheck:false,state:"Not attached"};
  if(upload.replaceable===true)return{canAttach:true,canCheck:false,state:upload.state==="rejected"?"This file was refused. Attach a new image.":"This upload ran out of time. Attach a new image."};
  const canCheck=upload.state==="pending"||upload.state==="quarantined";
  return{canAttach:false,canCheck,state:upload.state==="pending"?"Uploading":upload.state==="verified"?"File integrity checked · synthetic example":"Checking file"};
}
const V2_MESSAGES=new Set(["V2_PROOF_STATEMENT_UNAVAILABLE","V2_PROOF_UPLOAD_IN_PROGRESS"]);
/**
 * H1 PR-04 (#1383 desktop Codex P2): one command id per pressed action until its outcome is known. A lost answer (network
 * error, server error, unreadable body) keeps the id, so pressing again replays the same request instead of starting a
 * second upload; a definite answer (success or a named refusal) clears it.
 */
// #1383 round 2: an Attach that replaces an upload is keyed by the upload it replaces, so a lost Attach response that a
// read later confirmed never replays that (since expired) upload's command.
export function commandKey(body:Record<string,unknown>,replacing?:string|null){return[body.action,body.scopeItemId,body.uploadId,body.evidenceId,body.includesElectricalWork,body.action==="select_generated"?replacing:""].map(value=>String(value??"")).join("|")}
// #1383 round 2: only the newest read or command answer may set the panel, so a slow recovery read can't overwrite a
// later successful retry.
export function newestOnly(){let latest=0;return{start:()=>++latest,isLatest:(ticket:number)=>ticket===latest}}
// #1386 review: an attached file that isn't what the stage needs (a photo where the certificate is required) can be
// replaced before the stage completes; it stays recorded. A pending upload is finished first.
export const wrongProofFile=(upload:View["upload"]|undefined,complete:boolean)=>Boolean(upload&&upload.state!=="pending"&&upload.matchesRequirement===false&&!complete);
// Background load failures are announced in place. Only a failed user command
// moves focus to its error; a late read must not interrupt another panel’s keyboard path.
export function ProofStage({jobId,onDecisionCount,designed=false}:{jobId:string;designed?:boolean;onDecisionCount?:(count:number)=>void}){const active=useWatchdogActive();const v2=useV2CloseOut();const[view,setView]=useState<View|null>(null),[error,setError]=useState(""),[commandErrorVersion,setCommandErrorVersion]=useState(0),[busy,setBusy]=useState(false),alert=useRef<HTMLParagraphElement>(null),pending=useRef<Record<string,string>>({}),reads=useRef(newestOnly());const load=useCallback(async(attempt=0,ticket=reads.current.start()):Promise<void>=>{try{const response=await fetch(`/api/jobs/${jobId}/proof`,{cache:"no-store"});if(!response.ok)throw new Error("miss");const next=await response.json()as View;if(!reads.current.isLatest(ticket))return;setView(next);onDecisionCount?.(next.mandatoryDecisionCount)}catch{if(attempt<2){await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));return load(attempt+1,ticket)}if(reads.current.isLatest(ticket))setError("This proof record could not load. Try again.")}},[jobId,onDecisionCount]);useEffect(()=>{void load()},[load]);useEffect(()=>{if(commandErrorVersion>0)alert.current?.focus()},[commandErrorVersion]);async function command(body:Record<string,unknown>){setBusy(true);setError("");const key=commandKey(body,view?.upload?.id),commandId=pending.current[key]??=crypto.randomUUID();let settled=false;try{const response=await fetch(v2&&body.action==="answer_statement"?closeOutCommandPath(jobId,true,"proof"):`/api/jobs/${jobId}/proof`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-proof-command.v1",commandId,...body})});if(!response.ok){const refused=await response.json().catch(()=>null)as{code?:string;message?:string}|null;settled=response.status<500&&Boolean(refused?.code);if(settled)delete pending.current[key];if(V2_MESSAGES.has(refused?.code??"")&&refused?.message){setError(refused.message);setCommandErrorVersion(version=>version+1);if(body.action!=="answer_statement")await load();return}if(body.action!=="answer_statement")await load();throw new Error(body.action==="answer_statement"?"statement":"invalid")}if(body.action==="answer_statement"){delete pending.current[key];await load();return}const next=await response.json().catch(()=>null)as View|null;if(!next)throw new Error("unreadable");delete pending.current[key];settled=true;reads.current.start();setView(next);onDecisionCount?.(next.mandatoryDecisionCount)}catch{if(!settled&&body.action!=="answer_statement"){await load();setError("JobGuard could not confirm that. The latest state is shown; if the button is still there, press it again to retry the same request.")}else setError(body.action==="answer_statement"?"Your answer was not saved. Try again.":"This file cannot satisfy the required proof");setCommandErrorVersion(version=>version+1)}finally{setBusy(false)}}const upload=view?.upload,controls=proofUploadControls(upload),finalized=upload?.state==="verified",complete=Boolean(view?.completion),review=Boolean(view?.completion?.reviewRequired),wrongFile=wrongProofFile(upload,complete);
  // Only V2 supplies generatedFixture. A plain job page can read V2 proof without
  // the designed layout's close-out route, which is the only V2 writer for answers.
  const v2Proof = v2 || view?.generatedFixture !== undefined;
  const question = (
    <fieldset disabled={!active || busy || !view || view.canChange === false}>
      <legend>Does this job include electrical work?</legend>
      <button className={designed ? "btn" : undefined} type="button" aria-pressed={view?.statement?.includesElectricalWork === true} onClick={() => void command({action:"answer_statement",includesElectricalWork:true})}>Yes</button>
      <button className={designed ? "btn" : undefined} type="button" aria-pressed={view?.statement?.includesElectricalWork === false} onClick={() => void command({action:"answer_statement",includesElectricalWork:false})}>No</button>
    </fieldset>
  );
  return <section id="work-proof" className={designed ? "proof-stage designed-proof card card-body" : "proof-stage"} aria-labelledby="proof-title"><p className="eyebrow">Practice proof · generated example only</p><h2 id="proof-title">Proof of the work</h2>
  {!v2Proof ? question : v2 && active && view?.canChange && (
    <details>
      <summary style={{minHeight:44, cursor:"pointer"}}>Change proof requirement</summary>
      {question}
    </details>
  )}
  {view?.statement?<p data-testid="proof-statement">Builder’s statement: {view.statement.includesElectricalWork?"Yes":"No"}. Membership <span style={{overflowWrap:"anywhere"}}>{view.statement.membershipId}</span> · Server time {view.statement.recordedAt}</p>:(!v2Proof||!view)&&<p data-testid={view?"proof-statement-unanswered":"proof-statement-loading"}>{view?"You can optionally record a practice proof requirement.":"Loading proof record…"}</p>}
  <p>{view?.requiredEvidenceType==="completion_photo"?"Practice example: a completion photo":"Practice example: an electrical certificate"}</p><p>Use the supplied fictional image. Do not add real names, addresses, invoices or site photos.</p>{error&&<p className={designed ? "note error" : undefined} role="alert" tabIndex={-1} ref={alert}>{error}</p>}{wrongFile&&<p data-testid="proof-wrong-file" role="status">The attached file isn't what this stage needs. It stays recorded; attach the generated practice example above to replace it.</p>}<div className="proof-actions"><button className={designed ? "btn" : undefined} type="button" disabled={!active||busy||!view||(!controls.canAttach&&!wrongFile)} onClick={()=>view&&void command({action:"select_generated",scopeItemId:view.scopeItemId,fixture:view.generatedFixture??"completion-photo"})}>Attach generated practice image</button><button className={designed ? "btn" : undefined} type="button" disabled={!active||busy||!upload||!controls.canCheck} onClick={()=>upload?.objectVersionId&&void command({action:"finalize",uploadId:upload.id,objectVersionId:upload.objectVersionId})}>Check file integrity</button><button className={designed ? "btn" : undefined} type="button" disabled={!active||busy||!finalized||complete||wrongFile} onClick={()=>view&&upload?.evidenceId&&void command({action:"complete",evidenceId:upload.evidenceId,scopeItemId:view.scopeItemId})}>Complete this stage</button></div><dl><div><dt>Proof state</dt><dd data-testid="proof-state">{controls.state}</dd></div><div><dt>Stage status</dt><dd data-testid="stage-status">{complete?"Complete":"In progress"}</dd></div><div><dt>Required decisions</dt><dd data-testid="mandatory-decision-count">{view?.mandatoryDecisionCount??"—"}</dd></div>{review&&<div><dt>Stage review</dt><dd data-testid="stage-review">Proof needs review</dd></div>}<div><dt>External actions</dt><dd data-testid="real-external-actions">{view?.realExternalActions??0}</dd></div></dl>
  {!v2Proof&&complete&&!review&&<button className={designed ? "btn" : undefined} type="button" disabled={busy} onClick={()=>upload?.evidenceId&&void command({action:"invalidate",evidenceId:upload.evidenceId,reasonCode:"verification_invalid"})}>Simulate proof invalidation</button>}{review&&<p role="status">The completed history remains recorded. The required proof Decision is open again for rework.</p>}<p>File integrity and identity were checked. This is not a guarantee of work quality.</p></section>}
