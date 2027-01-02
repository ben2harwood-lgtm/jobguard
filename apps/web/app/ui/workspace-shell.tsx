"use client";
import { V2JobProfit } from "./v2-job-profit";
import { SimulationFeeStatements } from "./simulation-fee-statements";
import { PracticeFacts } from "./practice-facts";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Legacy } from "../(designed)/designed-ui";
import Link from "next/link";
import { jobWorkspaceResponseV1, type JobWorkspaceResponse } from "@jobguard/api/workspace-contracts";
import { captureWorkspaceResponseV1, type CaptureWorkspaceResponse } from "@jobguard/api/capture-contracts";
import { ReviewProposal } from "./review-proposal";
import { hasStartedWork, jobStatusLabels, mayOpenSavedQuote, requestedWorkspaceSection } from "./workspace-lifecycle";
import { PracticeJourney } from "./practice-journey";
import { Materials } from "./materials";
import { PurchaseOrder } from "./purchase-order";
import { SupplierDocuments } from "./supplier-documents";
import { SupplierMatch } from "./supplier-match";
import { ThingsToCheck } from "./things-to-check";
import { PreventionChecks } from "./prevention-checks";
import { Readiness } from "./readiness";
import { RelevanceInbox } from "./relevance-inbox";
import { CommercialIntegrity } from "./commercial-integrity";
import { ProofStage } from "./proof-stage";
import { WatchdogPanel, WatchdogStatusProvider } from "./watchdog-panel";
import { RecoveryCases } from "./recovery-cases";
import { JobParties } from "./job-parties";
import { RecoveryAllocations } from "./recovery-allocations";
import { PracticeReceipts } from "./practice-receipts";
import { PaymentFeeStatements } from "./payment-fee-statements";
import { CustomerMessages, JobDiary } from "./job-sources";
import { JobWorkState } from "./job-work-state";
import { FinalCheckReveal } from "./final-check-reveal";
const stages=["Scope","Quote","Work","Final account","Payment"];

// Tours can open pricing directly without triggering ordinary fragment navigation.
/** practiceTools=false (the V2 pilot): the demo-only practice tools are not mounted at all, so none of them reads or polls. */
export function WorkspaceShell({jobId,initialPricing=false,designed=false,pilot=false,practiceTools=true}:{jobId:string;initialPricing?:boolean;designed?:boolean;pilot?:boolean;practiceTools?:boolean}){
 // V2-SQ-I-1 (copied from #918): designed, the review, quote and customer-and-site cards sit outside the legacy wrapper;
 // every other panel keeps its legacy look inside one. designed=false keeps today's markup.
 const legacy=(children:ReactNode)=>designed?<div className="jgd-legacy jgd-tools"><div className="workspace-page">{children}</div></div>:children;
 const legacyWorkspace=(children:ReactNode)=>designed?<Legacy label="Saved job tools" cards>{children}</Legacy>:children;
 const[job,setJob]=useState<JobWorkspaceResponse["job"]|null>(null);
 const[capture,setCapture]=useState<CaptureWorkspaceResponse|null>(null);
 const[error,setError]=useState<"forbidden"|"unavailable"|null>(null);
 const[loading,setLoading]=useState(true),[fragment,setFragment]=useState("");
 const[completionLabel,setCompletionLabel]=useState<string|null>(null);
 const errorRef=useRef<HTMLHeadingElement>(null),generation=useRef(0),activeRequest=useRef<AbortController|null>(null);
 const currentJobId=useRef(jobId);currentJobId.current=jobId;
 const acceptSnapshot=useCallback((snapshot:CaptureWorkspaceResponse)=>{
  if(snapshot.jobId!==currentJobId.current)return;
  // A newer post-command read supersedes any pre-command navigation request.
  generation.current++;activeRequest.current?.abort();setCapture(snapshot);setJob(null);setError(null);setLoading(false);
 },[]);
 const load=useCallback(async(preserveView=false)=>{
  // Superseded same-job reads finish; the generation guard ignores their results.
  const current=++generation.current;const controller=new AbortController();activeRequest.current=controller;
  // Section navigation revalidates saved facts without tearing down local edits.
  if(!preserveView){setLoading(true);setJob(null);setCapture(null);setCompletionLabel(null);}setError(null);
  try{
   const proposalResponse=await fetch(`/api/jobs/${encodeURIComponent(jobId)}/proposal`,{cache:"no-store",signal:controller.signal});
   if(current!==generation.current)return;
   if(proposalResponse.ok){const parsed=captureWorkspaceResponseV1.parse(await proposalResponse.json());if(parsed.jobId!==jobId)throw new Error("WRONG_JOB_RESPONSE");if(current===generation.current){setCapture(parsed);setJob(null);}return;}
   // Only an absent capture permits the non-capture workspace. A failed capture
   // service must not be disguised as an apparently healthy partial workspace.
   if(proposalResponse.status!==404){setError(proposalResponse.status===401||proposalResponse.status===403?"forbidden":"unavailable");return;}
   const response=await fetch(`/api/jobs/${encodeURIComponent(jobId)}`,{cache:"no-store",signal:controller.signal});
   if(current!==generation.current)return;
   if(!response.ok){setError([401,403,404].includes(response.status)?"forbidden":"unavailable");return;}
   const parsed=jobWorkspaceResponseV1.parse(await response.json());if(parsed.job.id!==jobId)throw new Error("WRONG_JOB_RESPONSE");if(current===generation.current){setCapture(null);setJob(parsed.job);}
  }catch{if(current===generation.current&&!controller.signal.aborted)setError("unavailable");}
  finally{if(current===generation.current){activeRequest.current=null;setLoading(false);}}
 },[jobId]);
 useEffect(()=>{void load();return()=>{generation.current++;if(currentJobId.current!==jobId)activeRequest.current?.abort();}},[load]);
 useEffect(()=>{setFragment(window.location.hash);const changed=()=>{setFragment(window.location.hash);void load();};window.addEventListener("hashchange",changed);return()=>window.removeEventListener("hashchange",changed);},[load]);
 useEffect(()=>{if(error)errorRef.current?.focus();},[error]);
 // Explicit in-workspace controls retain mounted editors and unsaved drafts.
 // Ordinary URL/hash navigation still reloads saved reads, as on main.
 const navigateSection=(target:string)=>{
  history.replaceState(null,"",`${location.pathname}${location.search}${target}`);
  setFragment(target);
 };
 const section=capture?requestedWorkspaceSection(capture.status,fragment==="#variations-title"?"#work-proof":fragment):"scope";
 // Plain saved-job URLs retain the confirmed-scope step. Explicit job anchors
 // open the editor, including diary/customer panels nested inside the live journey.
 const pricing=initialPricing||section!=="scope"||Boolean(capture&&hasStartedWork(capture.status)&&fragment&&fragment!=="#scope");
 useEffect(()=>{
  if(loading||!capture||!fragment)return;
  const root=document.getElementById("captured-job-workspace");if(!root)return;
  if(!["#scope","#quote","#quote-prompts-title","#work-proof","#variations-title","#final-account-title","#final-check","#practice-tools","#job-diary","#customer-messages"].includes(fragment)&&!/^#(?:variation|invoice)-[a-f0-9-]{36}$/iu.test(fragment))return;
  const selector=fragment==="#quote"?"#quote":fragment==="#quote-prompts-title"?"#quote-prompts-title":fragment==="#scope"?"#scope":fragment==="#work-proof"?"#work-proof h2":fragment==="#variations-title"?"#variations-title":fragment==="#practice-tools"?"#practice-tools":fragment==="#final-check"?"#final-check":section==="final-account"?"#final-account-title":".quote-editor h2";
  let observer:MutationObserver|undefined;
  const source=/^#(?:variation|invoice)-[a-f0-9-]{36}$/iu.test(fragment)?fragment.slice(1):null;
  const focus=()=>{
   // Open the existing editor through its own control, retaining the mounted review and drafts.
   if(pricing&&!root.querySelector(".quote-editor")){
    const open=Array.from(root.querySelectorAll<HTMLButtonElement>(".confirmed-scope button")).find(button=>button.textContent==="Price the work");open?.click();
    if(open)return false;
   }
   const target=source?document.getElementById(source):root.querySelector<HTMLElement>(selector);if(!target||!root.contains(target))return false;const focusRegion=target.matches?.("h1,h2,h3")?(target.closest?.("section")??target):target;if(target!==document.activeElement&&focusRegion.contains?.(document.activeElement)&&document.activeElement!==document.body){(document.activeElement as HTMLElement).scrollIntoView?.({block:"center"});observer?.disconnect();return true;}for(let parent=target.parentElement;parent&&root.contains(parent);parent=parent.parentElement)if(parent instanceof HTMLDetailsElement)parent.open=true;target.style&&(target.style.scrollMarginTop="96px");target.tabIndex=-1;
   // Reveal the region first: focusing it can redirect focus to a journey control.
   // That control must be the final scroll destination, rather than the region.
   target.scrollIntoView({block:"start"});target.focus({preventScroll:true});
   const focused=document.activeElement as HTMLElement|null;
   if(focused&&focused!==target&&focusRegion.contains?.(focused))focused.scrollIntoView?.({block:"center"});
   observer?.disconnect();return true;};
  if(focus())return;
  observer=new MutationObserver(()=>{focus();});observer.observe(root,{childList:true,subtree:true});
  const timeout=window.setTimeout(()=>observer?.disconnect(),15000);
  return()=>{observer?.disconnect();window.clearTimeout(timeout);};
 },[capture,loading,section,fragment]);
 // A lifecycle change from another card (the V2 Plan's Switch live) re-reads saved facts and keeps local edits.
 useEffect(()=>{const changed=(event:Event)=>{if((event as CustomEvent).detail===jobId)void load(true);};window.addEventListener("job-lifecycle-changed",changed);return()=>window.removeEventListener("job-lifecycle-changed",changed);},[jobId,load]);
 if(loading||(capture&&capture.jobId!==jobId)||(job&&job.id!==jobId))return legacyWorkspace(<main className="workspace-page" aria-live="polite"><p>Loading your job…</p></main>);
 if(error)return legacyWorkspace(<main className="workspace-page"><section className="workspace-error" role="alert"><h1 ref={errorRef} tabIndex={-1}>{error==="forbidden"?"You cannot open this job":"Your job could not load"}</h1><p>{error==="forbidden"?(pilot ? "You can't open this job. It may belong to another firm or have been removed, or your sign-in may have ended." : "Use a job available to this practice session."):"Nothing was changed. Try loading the saved job again."}</p>{error==="unavailable"&&<button className="primary" onClick={()=>void load()}>Try again</button>}<Link href="/jobs">Back to Jobs</Link></section></main>);
 if(capture)return <WatchdogStatusProvider jobId={jobId} initialStatus={capture.status}>
  <main className={designed?"workspace-page designed-workspace":"workspace-page"} id="captured-job-workspace" data-testid="workspace-job-id" data-job-id={jobId}>
   {legacy(<header><h1>{capture.proposal.title}</h1><p className="status">{completionLabel??jobStatusLabels[capture.status]}</p></header>)}
   {!hasStartedWork(capture.status)&&<WatchdogPanel disableControls={false}><ProofStage designed={designed} pilot={pilot} jobId={jobId}/></WatchdogPanel>}
   {legacy(<>
   {/* Put stable section links before panels that load asynchronously. */}
   <nav className="workspace-stages" aria-label="Saved job sections"><a href="#scope" onClick={event=>{event.preventDefault();navigateSection("#scope");}}>Scope</a>{mayOpenSavedQuote(capture.status)&&<a href="#quote" onClick={event=>{event.preventDefault();navigateSection("#quote");}}>Quote</a>}{hasStartedWork(capture.status)&&<><a href="#work-proof" onClick={event=>{event.preventDefault();navigateSection("#work-proof");}}>Work and proof</a><a href="#final-account-title" onClick={event=>{event.preventDefault();navigateSection("#final-account-title");}}>Final account and invoices</a></>}</nav>
   {/* Rehearsal 24 Dec: the practice journey reads practice-only routes (fee illustration, Final Check run), so a pilot job never mounts it. */}{practiceTools&&<PracticeJourney jobId={jobId} status={capture.status} onSavedLabel={setCompletionLabel} onNavigate={navigateSection}/>}
   </>)}
   <JobParties designed={designed} pilot={pilot} jobId={jobId}/>
   <V2JobProfit key={`profit:${jobId}`} jobId={jobId}/>
   {/* The same saved status removes pre-live proof and enables the editor proof slot. */}
   <section id="scope" tabIndex={-1}><div id="quote" tabIndex={-1}><ReviewProposal designed={designed} key={jobId} result={capture} initialPricing={pricing} sectionNavigationKey={fragment} onSection={navigateSection} sectionView={fragment==="#scope"?"scope":pricing?"pricing":undefined} proofStage={hasStartedWork(capture.status)?(pilot?<WatchdogPanel disableControls={false}><ProofStage designed={designed} pilot jobId={jobId}/></WatchdogPanel>:undefined):null} beforeProof={<><JobWorkState designed={designed} jobId={jobId}/>{legacy(<><JobDiary key={`diary:${jobId}`} jobId={jobId} extrasHref="#variations-title"/><CustomerMessages key={`messages:${jobId}`} jobId={jobId}/></>)}</>} beforeInvoices={<FinalCheckReveal designed={designed} jobId={jobId} practice={practiceTools}/>} practiceTools={null} onSnapshot={acceptSnapshot} onScope={snapshot=>{if(snapshot.jobId!==currentJobId.current)return;acceptSnapshot(snapshot);setFragment("#scope");history.replaceState(null,"",`${location.pathname}${location.search}#scope`);}} back={()=>location.assign("/jobs")}/></div></section>
   {/* CW-09: in the design the demo-only practice tools fold under one closed header; #practice-tools opens it. */}
   {practiceTools&&(designed?(tools:ReactNode)=><details className="work-stage practice-tools-fold"><summary><span>Practice tools — demo only</span></summary>{legacy(tools)}</details>:legacy)(<>
   <hr/>
   <h2 id="practice-tools">Practice tools — demo only, not part of your job</h2>
   <p>These tools use fictional examples to explore Complete Works; they are separate from your job’s next steps.</p>
   <Materials jobId={jobId} scopeItemId={capture.proposal.lines[0]?.scopeItemId??""}/>
   <WatchdogPanel><PurchaseOrder jobId={jobId}/></WatchdogPanel>
   <WatchdogPanel><SupplierDocuments jobId={jobId}/></WatchdogPanel>
   <WatchdogPanel><SupplierMatch jobId={jobId}/></WatchdogPanel>
   <WatchdogPanel><ThingsToCheck jobId={jobId}/></WatchdogPanel>
   <WatchdogPanel><Readiness jobId={jobId}/></WatchdogPanel>
   <WatchdogPanel disableControls={false}><RelevanceInbox jobId={jobId}/></WatchdogPanel>
   <CommercialIntegrity jobId={jobId}/>
   {mayOpenSavedQuote(capture.status)&&<PreventionChecks jobId={jobId}/>}
   <RecoveryCases jobId={jobId}/>
   <PracticeReceipts jobId={jobId}/>
   <PracticeFacts jobId={jobId}/>
   <RecoveryAllocations jobId={jobId}/>
   <PaymentFeeStatements key={jobId} jobId={jobId}/>
   {hasStartedWork(capture.status)&&<SimulationFeeStatements key={`statements-${jobId}`} jobId={jobId}/>}
   <Link href={`/jobs/${jobId}/trial`} prefetch={false}>First job trial and card</Link>{" "}
   <Link href={`/jobs/${jobId}/recovery-journey`} prefetch={false}>Recovery practice guide</Link>
   </>)}
  </main>
 </WatchdogStatusProvider>;
 if(!job)return null;
 return legacyWorkspace(<WatchdogStatusProvider jobId={jobId} initialStatus={job.status}><main className="workspace-page"><Link href="/jobs" className="workspace-back">← Jobs</Link>{practiceTools&&<Link href={`/jobs/${jobId}/trial`} prefetch={false}>First job trial and card</Link>}<JobParties jobId={jobId}/><header><p className="eyebrow">Saved practice job</p><h1>{job.title}</h1><p className="status" data-testid="job-status">{jobStatusLabels[job.status]}</p><p>Server revision <strong data-testid="job-revision">{job.revision}</strong></p></header><nav className="workspace-stages" aria-label="Job stages">{stages.map((stage,index)=><a href={`#stage-${index}`} key={stage}>{stage}</a>)}</nav><PreventionChecks jobId={jobId}/><section id="stage-0"><h2>Scope</h2><p>Persistent job ID <code data-testid="job-id">{job.id}</code></p><p>Practice sandbox — synthetic data; nothing is sent or charged</p></section>{practiceTools&&<WatchdogPanel><PurchaseOrder jobId={jobId}/></WatchdogPanel>}<WatchdogPanel><SupplierDocuments jobId={jobId}/></WatchdogPanel><WatchdogPanel><SupplierMatch jobId={jobId}/></WatchdogPanel><WatchdogPanel><ThingsToCheck jobId={jobId}/></WatchdogPanel><WatchdogPanel><Readiness jobId={jobId}/></WatchdogPanel><WatchdogPanel disableControls={false}><RelevanceInbox jobId={jobId}/></WatchdogPanel><WatchdogPanel disableControls={false}><ProofStage jobId={jobId}/></WatchdogPanel>{stages.slice(1).map((stage,index)=><section id={`stage-${index+1}`} key={stage}><h2>{stage}</h2><p>Illustration — not yet connected to this job</p></section>)}{/* The older view (no saved recording) keeps its practice money panels out of the pilot too: the pilot refuses their reads. */}{practiceTools&&<><RecoveryCases jobId={jobId}/><PaymentFeeStatements key={jobId} jobId={jobId}/>{hasStartedWork(job.status)&&<SimulationFeeStatements key={`statements-${jobId}`} jobId={jobId}/>}</>}</main></WatchdogStatusProvider>);
}
