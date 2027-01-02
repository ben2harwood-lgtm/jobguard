"use client";
import { z } from "zod";
import { jobPageFetch as fetch } from "./job-page-fetch";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JobSummary, SessionView } from "../lib/contracts";
import { jobsResponseV1, sessionResponseV1, UiRequestError } from "../lib/contracts";
import { ReviewProposal, type ReviewCaptureResult } from "./review-proposal";
import { byRoom, reviewRows } from "./draft-rooms";
import { Card, Note, PRACTICE_SESSION_GENERATION_KEY, startPracticeSession } from "../(designed)/designed-ui";
import { captureErrorMessage } from "./capture-error-message";
import { LocalDictation } from "./local-dictation";
import { DecisionInbox } from "./decision-inbox";
import { VariationFlow } from "./variation-flow";
import { FeeStatement } from "./fee-statement";
import { ProofCapture } from "./proof-capture";
import { FinalAccount } from "./final-account";
import Link from "next/link";
import { JobsOnTheGoLine } from "../meter/meter-screen";
import { pilotModeNow } from "./pilot-mode";
import { PILOT_FOOTER_NOTE } from "./pilot-words";

const practiceProfileView = z.object({ profile: z.object({ version: z.literal("firm-profile.v1"), tradingName: z.string().trim().min(1) }).nullable() });

const statusLabels: Record<JobSummary["status"], string> = { draft: "Being drafted", quoting: "Quote being prepared", accepted: "Customer said yes", live: "Work under way", invoiced: "Invoice sent", paid: "Customer paid", lost: "Did not go ahead" };
const tourSteps = [
  { title: "Welcome to Complete Works", body: "Complete Works turns your notes into a quote, keeps proof and extras together, and helps you finish the bill without typing everything twice.", target: "" },
  { title: "1. These are your jobs", body: "Your jobs are all in one place. We have put in an example job so you can see what a job looks like.", target: "jobs-list" },
  { title: "2. Start by describing the work", body: "Tap Start a new job, then type or paste what you plan to do. In the full service, you can talk it through too.", target: "start-job" },
  { title: "3. Check the draft", body: "Complete Works makes a draft from your words. Check and change it first — nothing is sent to a customer yet.", target: "start-job" },
  { title: "4. Send it when you are happy", body: "Price the checked work, preview the quote, then choose to send it or record that the customer accepted it.", target: "example-job" },
  { title: "5. Keep the job up to date", body: "While you work, add photos as proof and log any extra work so it is not forgotten.", target: "job-tools" },
  { title: "6. Finish with a clear bill", body: "Build the final account from the agreed work and extras. The fee illustration is only an example — this demo never charges you.", target: "job-tools" },
];

async function responseJson(response: Response) { if (!response.ok) { const body = await response.json().catch(() => ({})) as { code?: string }; const code = ["UNAUTHENTICATED", "TENANT_FORBIDDEN", "NOT_FOUND"].includes(body.code ?? "") ? body.code as "UNAUTHENTICATED" | "TENANT_FORBIDDEN" | "NOT_FOUND" : "UNAVAILABLE"; throw new UiRequestError(code); } return response.json() as Promise<unknown>; }

export function JobGuardApp({ hasCompanySession = false, blankPractice = false, linkedPractice = false, practiceFirmLabel = "Builder's practice firm" }: { hasCompanySession?: boolean; blankPractice?: boolean; linkedPractice?: boolean; practiceFirmLabel?: string }) {
  const [session,setSession]=useState<SessionView|null>(null), [checking,setChecking]=useState(true), [tenantId,setTenantId]=useState(""), [jobs,setJobs]=useState<JobSummary[]>([]), [decisionCounts,setDecisionCounts]=useState({mandatory:0,advisory:0,pending:0}), [loading,setLoading]=useState(false), [error,setError]=useState<UiRequestError|null>(null), [search,setSearch]=useState(""), [walking,setWalking]=useState(false), [showDecisions,setShowDecisions]=useState(false), [showAccount,setShowAccount]=useState(false), [showVariation,setShowVariation]=useState(false), [showProof,setShowProof]=useState(false), [showFinalAccount,setShowFinalAccount]=useState(false), [showFeeStatement,setShowFeeStatement]=useState(false), [tourStep,setTourStep]=useState<number|null>(null);
  const requestId=useRef(0);
  const [resetting,setResetting]=useState(false), [confirmReset,setConfirmReset]=useState(false);
  const checkSession=useCallback(async()=>{try{if(blankPractice&&!linkedPractice) await responseJson(await fetch("/api/practice-company",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"blank-practice-company.v1",action:"start"})}));const parsed=sessionResponseV1.safeParse(await responseJson(await fetch("/api/session",{cache:"no-store"})));if(!parsed.success)throw new UiRequestError("INVALID_RESPONSE");if(parsed.data.blankCompany){let name=practiceFirmLabel;if(linkedPractice){const profile=practiceProfileView.parse(await responseJson(await fetch("/api/firm-profile",{cache:"no-store"})));name=profile.profile?.tradingName||name;}parsed.data.tenants=parsed.data.tenants.map(tenant=>({...tenant,name}));}setSession(parsed.data);setTenantId(current=>parsed.data.tenants.some(t=>t.id===current)?current:parsed.data.tenants[0]?.id||"");}catch(caught){requestId.current++;setSession(null);setJobs([]);setTenantId("");setDecisionCounts({mandatory:0,advisory:0,pending:0});setError(caught instanceof UiRequestError?caught:new UiRequestError("UNAVAILABLE"));}finally{setChecking(false);}},[blankPractice,linkedPractice,practiceFirmLabel]);
  useEffect(()=>{void checkSession();},[checkSession]);
  useEffect(()=>{
    if(!linkedPractice)return;
    const refresh=()=>{if(document.visibilityState!=="hidden")void checkSession();};
    window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);
    return()=>{window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};
  },[linkedPractice,checkSession]);
  useEffect(()=>{if(session&&!session.blankCompany&&localStorage.getItem("jobguard-tour-complete-v1")!=="yes")setTourStep(0);},[session]);
  const loadJobs=useCallback(async(selected:string)=>{const ownRequest=++requestId.current;setLoading(true);setError(null);setJobs([]);try{const parsed=jobsResponseV1.safeParse(await responseJson(await fetch(`/api/jobs?tenantId=${encodeURIComponent(selected)}`,{cache:"no-store"})));if(!parsed.success||parsed.data.tenantId!==selected)throw new UiRequestError("INVALID_RESPONSE");if(ownRequest===requestId.current)setJobs(parsed.data.jobs);}catch(caught){if(ownRequest===requestId.current){setError(caught instanceof UiRequestError?caught:new UiRequestError("UNAVAILABLE"));if(caught instanceof UiRequestError&&caught.code==="UNAUTHENTICATED"){setSession(null);setTenantId("");setJobs([]);setDecisionCounts({mandatory:0,advisory:0,pending:0});}}}finally{if(ownRequest===requestId.current)setLoading(false);}},[]);
  useEffect(()=>{if(session&&tenantId)void loadJobs(tenantId);},[session,tenantId,loadJobs]);
  useEffect(()=>{if(!session||!tenantId)return;let current=true;void fetch(`/api/decisions?tenantId=${encodeURIComponent(tenantId)}`,{cache:"no-store"}).then(async response=>response.ok?response.json():null).then((value:{counts?:typeof decisionCounts}|null)=>{if(current&&value?.counts)setDecisionCounts(value.counts)}).catch(()=>{});return()=>{current=false;};},[session,tenantId]);
  async function signIn(){setChecking(true);setError(null);try{await responseJson(await startPracticeSession());await checkSession();}catch{setError(new UiRequestError("UNAVAILABLE"));setChecking(false);}}
  async function resetCompany(){
    setResetting(true);setError(null);
    try {
      let csrfToken: string | undefined;
      if(linkedPractice){const identity=await responseJson(await fetch("/api/auth/session",{cache:"no-store"})) as {csrfToken:string};csrfToken=identity.csrfToken;}
      await responseJson(await fetch(linkedPractice?"/api/auth/practice":"/api/practice-company",{method:"POST",headers:{"content-type":"application/json",...(csrfToken?{"x-csrf-token":csrfToken}:{})},body:JSON.stringify({version:linkedPractice?"linked-practice-company.v1":"blank-practice-company.v1",action:"reset"})}));
      // Drop in-flight projections and all job-specific UI when ownership changes.
      requestId.current++;setJobs([]);setSearch("");setDecisionCounts({mandatory:0,advisory:0,pending:0});showJobs();setTourStep(null);setConfirmReset(false);
      await checkSession();await loadJobs(tenantId);
    } catch(caught) {requestId.current++;setJobs([]);setSession(null);setConfirmReset(false);setError(caught instanceof UiRequestError?caught:new UiRequestError("UNAVAILABLE"));}
    finally {setResetting(false);}
  }
  function finishTour(){localStorage.setItem("jobguard-tour-complete-v1","yes");setTourStep(null);}
  function showJobs(){setWalking(false);setShowDecisions(false);setShowAccount(false);setShowVariation(false);setShowProof(false);setShowFinalAccount(false);setShowFeeStatement(false);}
  function showDecisionInbox(){showJobs();setShowDecisions(true);}
  function showAccountPage(){showJobs();setShowAccount(true);}
  const visible=useMemo(()=>jobs.filter(job=>`${job.title} ${job.customerLabel}`.toLowerCase().includes(search.toLowerCase())),[jobs,search]);
  if(checking)return <main className="centred" aria-live="polite"><p>Getting the demo ready…</p></main>;
  if(!session&&linkedPractice)return <section aria-label="Practice re-entry"><h1>Re-enter your practice firm</h1><p>Your practice access could not be confirmed. Your previous jobs have not been deleted. Use Open my jobs in your verified account to recover the current firm. A reset will not be repeated.</p><a href="/sign-in" style={{display:"inline-flex",minHeight:44,alignItems:"center"}}>Sign in and re-enter</a></section>;
  if(!session)return <main className="signin"><div className="brand"><Logo/><span>Complete Works</span></div><section className="signin-card"><JobsOnTheGoLine hasCompanySession={hasCompanySession}/><p className="eyebrow">Try Complete Works</p><h1>Keep every job and every pound on track.</h1><p className="lede">Turn your notes into a quote, keep a record as the work changes, and build the final bill in one place.</p>{error&&<ErrorPanel error={error} retry={()=>void checkSession()}/>}<button className="primary start-demo" type="button" onClick={()=>void signIn()}>Start the demo</button><a href="/practice-company" style={{display:"block",minHeight:44,paddingTop:12}}>Start with an empty practice firm</a><a href="/sign-in" style={{display:"block",minHeight:44,paddingTop:12}}>Entered-code practice sign-in</a><a href="/demo-s" style={{display:"block",minHeight:44,paddingTop:12}}>Small-builder practice chooser</a><p className="demo-safety">A safe demo, nothing is really sent, charged, or saved to a real customer.</p></section></main>;
  const activeTarget=tourStep===null?"":tourSteps[tourStep]?.target ?? "";
  return <div className="app-shell">
    <aside><a className="brand" href="#main" onClick={showJobs}><Logo/><span>Complete Works</span></a>{!pilotModeNow()&&<a href="/demo-s">Small-builder practice chooser</a>}<nav aria-label="Main menu"><button className={!showDecisions&&!showAccount?"active":""} type="button" aria-label="Jobs" onClick={showJobs}><Icon name="jobs"/>Jobs <span className="nav-count" data-testid="jobs-navigation-decision-count" aria-hidden="true">{decisionCounts.pending}</span></button><button className={showDecisions?"active":""} type="button" onClick={showDecisionInbox}><Icon name="bell"/>Decisions <span className="nav-count">{decisionCounts.pending}</span></button><button className={showAccount?"active":""} type="button" onClick={showAccountPage}><Icon name="user"/>Account</button></nav><div className="pilot-note">{pilotModeNow()?<><strong>Your own real jobs</strong><span>{PILOT_FOOTER_NOTE}</span></>:<><strong>Safe practice demo</strong><span>No messages or payments are sent. No Complete Works fees are charged.</span></>}</div></aside>
    <div className="workspace"><header><button className="mobile-brand" type="button" aria-label="Complete Works home" onClick={showJobs}><Logo/></button><button className="help-button" type="button" onClick={()=>setTourStep(0)}>ⓘ How it works</button><label className="tenant-picker">Your business<select aria-label="Select workspace" value={tenantId} onChange={e=>{setSearch("");setJobs([]);setTenantId(e.target.value);}}>{session.tenants.map(t=><option value={t.id} key={t.id}>{t.name}</option>)}</select></label><div className="person"><span className="avatar">AB</span><span>{session.principal.displayName}</span></div></header>
      <main id="main" tabIndex={-1}>{session.blankCompany&&<section aria-label={session.tenants[0]?.name??practiceFirmLabel}><h1>{session.tenants[0]?.name??practiceFirmLabel}</h1>{!pilotModeNow()&&<p>Use made-up jobs only. Do not enter real customer names, addresses or photos.</p>}{pilotModeNow()?null:confirmReset?<div role="group" aria-label="Confirm practice reset"><p>Start empty again? Your previous practice is retained, but this browser will no longer open it.</p><button type="button" disabled={resetting} onClick={()=>void resetCompany()}>{resetting?"Resetting…":"Yes, reset practice firm"}</button><button type="button" disabled={resetting} onClick={()=>setConfirmReset(false)}>Keep practising</button></div>:<button type="button" onClick={()=>setConfirmReset(true)}>Reset practice firm</button>}{error&&<ErrorPanel error={error} retry={()=>void checkSession()}/>}</section>}{showFeeStatement?<FeeStatement jobId={jobs[0]?.id??""}/>:showFinalAccount?<FinalAccount close={()=>setShowFinalAccount(false)}/>:showProof?<ProofCapture close={()=>setShowProof(false)}/>:showVariation?<VariationFlow close={()=>setShowVariation(false)}/>:showDecisions?<DecisionInbox close={showJobs} tenantId={tenantId} onCounts={setDecisionCounts}/>:showAccount?<AccountView session={session}/>:walking?<WalkIt {...(session.blankCompany?{mode:"own" as const}:{})} tenantId={tenantId} close={()=>setWalking(false)}/>:<JobsHome {...{blankCompany:!!session.blankCompany,hasCompanySession,visible,search,setSearch,error,loading,tenantId,loadJobs,setWalking,setShowFeeStatement,setShowFinalAccount,setShowProof,setShowVariation,activeTarget}}/>}</main>
      <nav className="bottom-nav" aria-label="Mobile navigation"><button className={!showDecisions&&!showAccount?"active":""} type="button" aria-label="Jobs" onClick={showJobs}><Icon name="jobs"/>Jobs <span className="nav-count" aria-hidden="true">{decisionCounts.pending}</span></button><button className={showDecisions?"active":""} type="button" onClick={showDecisionInbox}><Icon name="bell"/>Decisions</button><button className={showAccount?"active":""} type="button" onClick={showAccountPage}><Icon name="user"/>Account</button></nav>
    </div>{tourStep!==null&&<Tour step={tourStep} setStep={setTourStep} finish={finishTour}/>}</div>;
}

type HomeProps={blankCompany:boolean;hasCompanySession:boolean;visible:JobSummary[];search:string;setSearch:(v:string)=>void;error:UiRequestError|null;loading:boolean;tenantId:string;loadJobs:(v:string)=>Promise<void>;setWalking:(v:boolean)=>void;setShowFeeStatement:(v:boolean)=>void;setShowFinalAccount:(v:boolean)=>void;setShowProof:(v:boolean)=>void;setShowVariation:(v:boolean)=>void;activeTarget:string};
function JobsHome(p:HomeProps){return <><JobsOnTheGoLine hasCompanySession={p.hasCompanySession}/>{!p.blankCompany&&<section className="practice-launch"><p className="eyebrow">Private practice sandbox</p><h1>Try the whole job safely</h1><p>Start with the supplied fictional £1,000 decorating job, then move the simulation forward one clear step at a time.</p><StartPractice/></section>}<section className={`jobs-hero ${p.activeTarget==="start-job"?"tour-target":""}`} data-tour="start-job"><p className="eyebrow">Start here</p><h2>Jobs</h2>{p.blankCompany&&!pilotModeNow()&&<a href="/practice-company/walkthrough">Walk your first practice job</a>}<p>Tell Complete Works what the work involves. It will make a draft for you to check before anything goes further.</p><button className="primary hero-button" type="button" onClick={()=>p.setWalking(true)}>＋ Start a new job</button><small>Describe the work in your own words. You can check and change everything.</small></section>{!p.blankCompany&&<section className={`job-tools ${p.activeTarget==="job-tools"?"tour-target":""}`} data-tour="job-tools" aria-label="Tools for jobs already under way"><h2>Already working on a job?</h2><div className="tool-grid"><Tool title="Add a photo" text="Keep proof of finished work or something found on site." action={()=>p.setShowProof(true)}/><Tool title="Add extra work" text="Record work added after the original quote." action={()=>p.setShowVariation(true)}/><Tool title="Prepare the final bill" text="Use the agreed quote, extras and proof at the end of the job." action={()=>p.setShowFinalAccount(true)}/><Tool title="See the fee example" text="See an illustration only. Nothing is charged in this demo." action={()=>p.setShowFeeStatement(true)}/></div></section>}<div className="list-heading"><div><h2>{pilotModeNow()?"Your jobs":"Jobs in this demo"}</h2><p>Open a job to see where it is up to.</p></div><label className="search"><span>Find a job</span><input aria-label="Search jobs" value={p.search} onChange={e=>p.setSearch(e.target.value)} placeholder="Job or customer name"/><small>Type part of a job or customer name.</small></label></div>{p.error?<ErrorPanel error={p.error} retry={()=>void p.loadJobs(p.tenantId)}/>:p.loading?<div className="state" aria-live="polite"><span className="spinner"/>Loading your jobs…</div>:p.visible.length===0?<div className="empty"><span className="empty-icon">⌂</span><h2>{p.search?"No jobs match that search":"Ready for your first job"}</h2><p>{p.search?"Try another job or customer name.":"Tap Start a new job above and describe the work. Complete Works will guide you from there."}</p></div>:<section id="jobs" className={`job-grid ${p.activeTarget==="jobs-list"?"tour-target":""}`} data-tour="jobs-list" aria-label="Jobs">{p.visible.map((job,index)=><JobCard job={job} key={job.id} example={!p.blankCompany&&index===0} highlighted={p.activeTarget==="example-job"&&index===0}/>)}</section>}</>}
function StartPractice(){const[busy,setBusy]=useState(false),[error,setError]=useState("");async function start(){setBusy(true);setError("");try{const response=await fetch("/api/sandbox/runs",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({contractVersion:"sandbox_command_v1",commandId:crypto.randomUUID(),scenario:"core-1000",environment:"synthetic_demo"})});const body=await response.json() as {run?:{id:string};code?:string};if(!response.ok||!body.run)throw new Error(body.code);location.assign(`/practice/${body.run.id}`)}catch(e){setError(`Your practice run could not start (${String((e as Error).message)}). Try again.`);setBusy(false)}}return <><button className="primary" type="button" disabled={busy} onClick={()=>void start()}>Start a fresh practice run</button>{error&&<p role="alert">{error}</p>}</>}
function AccountView({session}:{session:SessionView}){return <section className="account-view"><p className="eyebrow">{pilotModeNow()?"Your firm":"Safe practice demo"}</p><h1>Account</h1><Link className="card-action" href="/admin/contractor">Contractor organisation practice</Link><Link className="card-action" href="/contractor/work-orders">Contractor work orders</Link><Link className="card-action" href="/contractor/dashboard">Contractor dashboard</Link><p className="screen-intro">{pilotModeNow()?PILOT_FOOTER_NOTE:"Your demo profile and workspace. Nothing here can send a message, take a payment or create a Complete Works fee."}</p><article><h2>{session.principal.displayName}</h2><p>{pilotModeNow()?"Signed in to your firm.":"Signed in to a synthetic demo only."}</p><dl><div><dt>Workspaces</dt><dd>{session.tenants.length}</dd></div><div><dt>{pilotModeNow()?"Charging":"Demo charging"}</dt><dd>Off</dd></div></dl></article></section>}
function Tool({title,text,action}:{title:string;text:string;action:()=>void}){return <article><button type="button" onClick={action}>{title}<span aria-hidden="true">→</span></button><p>{text}</p></article>}
function Tour({step,setStep,finish}:{step:number;setStep:(n:number)=>void;finish:()=>void}){const item=tourSteps[step]!;return <div className="tour-layer" role="dialog" aria-modal="true" aria-labelledby="tour-title"><div className="tour-card"><p className="tour-count">{step===0?"A quick tour":`Step ${step} of ${tourSteps.length-1}`}</p><h2 id="tour-title">{item.title}</h2><p>{item.body}</p><div className="tour-actions"><button type="button" className="skip" onClick={finish}>Skip tour</button>{step>0&&<button type="button" onClick={()=>setStep(step-1)}>Back</button>}<button type="button" className="primary" onClick={()=>step===tourSteps.length-1?finish():setStep(step+1)}>{step===tourSteps.length-1?"Show me my jobs":"Next"}</button></div></div></div>}
function JobCard({job,example,highlighted}:{job:JobSummary;example:boolean;highlighted:boolean}){const delivery=job.document.delivery==="unknown"?"Open this job to check its documents":job.document.delivery==="delivered"?"Sent":job.document.delivery==="queued"?"Waiting to send — not sent yet":job.document.delivery==="outcome_unknown"?"We need to check whether it sent":"Not sent";const payment=job.customerPayment==="unknown"?"Open this job to check customer payment":job.customerPayment==="settled"?"Customer has paid":job.customerPayment==="part_paid"?"Customer has paid some":job.customerPayment==="due"?"Customer payment is due":"No payment due yet";const workspaceLabel=job.title==="Practice kitchen"?"Open this job":`Open ${job.title}`;return <article className={`job-card ${highlighted?"tour-target":""}`} data-tour={example?"example-job":undefined}>{example&&<span className="example-label">Example job</span>}<div className="job-top"><span className={`status ${job.status}`}>{statusLabels[job.status]}</span><span className="updated">{job.updatedLabel}</span></div><h2>{job.title}</h2><p>{job.customerLabel}</p><p>{job.siteLabel}</p><dl><div><dt>Quote or invoice</dt><dd>{job.document.reference??(job.document.kind==="unknown"?"Details unavailable":"None yet")} · {delivery}</dd></div><div><dt>Customer payment</dt><dd>{payment}</dd></div></dl>{job.pilotNoCharge&&<p className="pilot-badge">No-charge pilot · no Complete Works fee paid</p>}<Link className="card-action" href={`/jobs/${job.id}`} aria-label={workspaceLabel}><span>Open this job</span><span aria-hidden="true">→</span></Link></article>}
function ErrorPanel({error,retry}:{error:UiRequestError;retry:()=>void}){const copy=error.code==="TENANT_FORBIDDEN"||error.code==="NOT_FOUND"?["You cannot open this job","It belongs to another business or is no longer available."]:error.code==="INVALID_RESPONSE"?["We could not check this information","Nothing changed. Please load it again."]:["Your jobs did not load","Your work is safe. Check your connection and try again."];return <section className="error" role="alert"><span aria-hidden="true">!</span><div><h2>{copy[0]}</h2><p>{copy[1]}</p><p className="error-code">Error: {error.code}</p></div><button type="button" onClick={retry}>Try again</button></section>}
function Logo(){return <span className="logo" aria-hidden="true">JG</span>} function Icon({name}:{name:string}){return <span className="icon" aria-hidden="true">{name==="jobs"?"▣":name==="bell"?"◇":"?"}</span>}

const referenceWalk=`Practice decorating. Protect room £200.00. Prepare walls £200.00. Paint walls £200.00. Finish trim £200.00. Clean site £100.00. Replace shelves`;
type CaptureResult=ReviewCaptureResult;
export function WalkIt({tenantId,close,initialText,mode="example",reviewHref=(id:string)=>`/jobs/${id}`,onCaptured,designed=false,hostedSpeech=false,practiceJob=false,pageSession,pilot=false}:{designed?:boolean;hostedSpeech?:boolean;/* CW-46: a pilot builder's own real job, not a demo. */pilot?:boolean;practiceJob?:boolean;/** CW-22: the page's sign-in binding, sent with a practice draft so the server can refuse one from an older tab. */pageSession?:string|undefined;tenantId:string;close:()=>void;initialText?:string;mode?:"own"|"example";reviewHref?:(id:string)=>string;onCaptured?:(result:ReviewCaptureResult)=>void}) {
  const [reviewing,setReviewing]=useState(false),
    [textValue,setTextValue]=useState(initialText ?? (mode==="own"?"":referenceWalk)),
    [dictation,setDictation]=useState<{raw:string;method:"local"|"hosted";text:string;unsure:{start:number;end:number}[]}|null>(null),
    [result,setResult]=useState<CaptureResult|null>(null),
    [message,setMessage]=useState(""),
    [busy,setBusy]=useState(false);
  // A capture ID belongs to one session's exact source bytes and provenance.
  // Keep confirmed IDs for this open screen; persist only unknown outcomes across reloads.
  const captureIds=useRef(new Map<string,string>()), submitting=useRef(false);
  if(reviewing&&result)return <ReviewProposal result={result} back={()=>setReviewing(false)}/>;

  function sourceChanged() {
    setResult(null);
    setMessage(result ? "Make your draft again to use these work details. Previously saved drafts stay in Jobs." : "");
  }
  async function submit() {
    if(submitting.current)return;
    // Spaces or new lines alone are no work details: say so here, keeping the text, rather than send a capture the parser refuses.
    if(textValue.trim()===""){setMessage(captureErrorMessage("INVALID_CAPTURE",true));return;}
    const input={
      contractVersion:"job_capture_v1",
      requested_tenant_id:tenantId,
      // Words from the hosted speech service are sent as checked text: the on-device record (no audio uploaded) would be untrue.
      source:dictation&&dictation.method==="local"?{
        kind:"browser_local_transcript",text:textValue,
        acquisition:{contractVersion:"browser_local_dictation_v1",language:"en-GB",processLocally:true,audioUploaded:false,audioStored:false,humanEdited:textValue!==dictation.raw}
      }:{kind:"text",text:textValue,
        // Q134: unsure figure spans index exactly the words "Use these words" gave; after any edit here they are not sent.
        ...(dictation&&dictation.method==="hosted"&&dictation.unsure.length&&textValue===dictation.text?{unsureSpans:dictation.unsure}:{})},
      fixtureId:"deterministic-local-v1",
      // CW-22: the guided first job's draft is made and marked as the firm's practice job in one step.
      ...(practiceJob?{practiceJob:true}:{})
    };
    const snapshot=JSON.stringify(input);
    // The ref closes the same-tick double-click window before React renders disabled controls.
    submitting.current=true;setBusy(true);setMessage("Making your draft…");
    try {
      const generation=sessionStorage.getItem(PRACTICE_SESSION_GENERATION_KEY)??crypto.randomUUID();
      sessionStorage.setItem(PRACTICE_SESSION_GENERATION_KEY,generation);
      // Survive a reload after an unknown outcome without storing source words or credentials.
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(snapshot));
      const key=`jobguard-capture-v1:${generation}:${tenantId}:${Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("")}`;
      const stored=captureIds.current.get(key)??sessionStorage.getItem(key);
      let captureId=stored===null?crypto.randomUUID():z.uuid().parse(stored);
      // Fail before sending if retry identity cannot be retained for a reload.
      sessionStorage.setItem(key,captureId);
      captureIds.current.set(key,captureId);
      const send=()=>fetch("/api/jobs/capture",{method:"POST",headers:{"content-type":"application/json",...(practiceJob&&pageSession?{"x-jobguard-page-session":pageSession}:{})},body:JSON.stringify({...input,captureId})});
      let response=await send();
      if(!response.ok){
        const {code}=await response.json() as {code?:string};
        if(code!=="NOT_FOUND"||stored===null)throw new Error(code);
        // A credential replaced elsewhere can leave an inaccessible retry ID behind.
        // Only an explicit NOT_FOUND permits one fresh attempt, never an unknown outcome.
        sessionStorage.removeItem(key);captureIds.current.delete(key);
        captureId=crypto.randomUUID();
        sessionStorage.setItem(key,captureId);captureIds.current.set(key,captureId);
        response=await send();
        if(!response.ok)throw new Error(((await response.json())as{code?:string}).code);
      }
      const captured=await response.json() as CaptureResult;
      sessionStorage.removeItem(key);
      setResult(captured);onCaptured?.(captured);
      setMessage("Your draft is ready. Check it below — nothing has been sent.");
    } catch(error) {
      setMessage(captureErrorMessage((error as Error).message,textValue.trim()===""));
    } finally {
      submitting.current=false;setBusy(false);
    }
  }
  const draft=<>
      {!result?<p>Make a draft from these work details. Any previously saved drafts stay in Jobs.</p>:<>
        {designed?<Note>Draft only · check it first · nothing sent</Note>:<p className="pilot-badge">Draft only · check it first · nothing sent</p>}
        <p>Proposal lines: <strong data-testid="proposal-line-count">{result.proposal.lines.length}</strong></p>
        <p>Check every line. You can change, remove or add work on the next screen.</p>
        {/* V2-SQ-N: lines under their room headings, in the review screen's order, price on the right. */}
        <div data-testid="draft-rooms">{byRoom(reviewRows(result)).map(group=><section key={group.room} aria-label={group.room}><h3>{group.room}</h3><ol>{group.rows.map(line=><li key={line.id} style={{display:"flex",justifyContent:"space-between",gap:12}}><strong>{line.description}</strong><span style={{marginInlineStart:"auto",textAlign:"right",whiteSpace:"nowrap"}}>{line.unitPricePence===null?"Price needed":`£${(line.unitPricePence/100).toFixed(2)}`}</span></li>)}</ol></section>)}</div>
        <h3>One thing to check</h3>{result.proposal.questions.map(({question})=><p key={question.value}>? {question.value}</p>)}
        <details><summary>See the original words saved with this draft</summary><pre>{result.source.text}</pre></details>
        <button className={designed?"btn primary wide":"primary wide"} type="button" onClick={()=>location.assign(reviewHref(result.jobId))}>Check and edit my draft</button>
        <p className="helper">Next, approve each line and answer anything Complete Works was unsure about.</p>
      </>}
  </>;
  const draftTitle=result?"Here is the draft Complete Works made":"Your draft will appear here";
  return <section className={designed?"walk designed-capture":"walk"}>
    <button type="button" className={designed?"btn ghost back":"back"} onClick={close}>← Back to jobs</button>
    <p className={designed?"kicker":"eyebrow"}>{pilot?"New job":"New job · safe demo"}</p><h1>Walk the job</h1>
    <p className="screen-intro">Say or type the job the way you'd tell the customer. Complete Works splits it into lines for you to check.</p>
    <LocalDictation submitLabel="Make my draft" {...(designed?{typedInputId:"walk-source"}:{})} designed={designed} hostedSpeech={hostedSpeech} applyDisabled={busy} onUse={(text,raw,method="local",unsure=[])=>{if(submitting.current)return;setTextValue(text);setDictation({raw,method,text,unsure});sourceChanged();}}/>
    <div className="walk-grid"><div className={designed?"walk-input card card-body form":"walk-input"}>
      <label htmlFor="walk-source"><strong>Work details</strong><span>{mode==="own"?"Describe your own job. The example is a hint only.":"Example — replace this with your own words"}</span></label>
      <textarea id="walk-source" aria-describedby="walk-help" placeholder={mode==="own"?(pilotModeNow()?referenceWalk.replace(/^Practice decorating\. /u,"For example: "):referenceWalk):undefined} value={textValue} disabled={busy} onChange={e=>{if(submitting.current)return;setTextValue(e.target.value);sourceChanged();}} rows={15}/>
      <p id="walk-help" className="helper">Include the job name, each piece of work and a price if you know it. Missing prices can be added later.</p>
      <button className={designed?"btn primary wide":"primary wide"} type="button" disabled={busy} onClick={()=>void submit()}>Make my draft</button>
      <p className="helper">This only makes a draft for you to check. It does not send anything.</p>
      <p className="result-message">{message}</p>
    </div>{designed
      ?<Card className="capture-proposal" title={draftTitle}><div className="card-body" aria-label="Cited proposal">{draft}</div></Card>
      :<div className="proposal" aria-label="Cited proposal"><h2>{draftTitle}</h2>{draft}</div>}
    </div>
  </section>;
}
