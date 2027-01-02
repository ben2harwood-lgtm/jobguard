"use client";
import { JOB_SAVED_EVENT, jobPageFetch as fetch } from "./job-page-fetch";
import {useCallback,useEffect,useRef,useState} from "react";
import {variationWorkspaceResponseV1,type VariationWorkspaceResponse} from "@jobguard/api/variation-contracts";
import { catchPriceProposals, finalCheckReadV1 } from "./final-check-reveal-view";
import { LocalDictation } from "./local-dictation";
import { LINKED_JOB_COPY } from "@jobguard/core";
/** Q144 DF-13: the most words one said extra keeps (the API's cap); longer is refused on screen, never cut. */
export const SAID_WORDS_LIMIT=50_000;
/** The description box holds 500 characters; longer words fill it with their opening and say so. */
export function saidDescription(text:string):{description:string;shortened:boolean}{const words=text.trim().replace(/\s+/gu," ");if(words.length<=500)return{description:words,shortened:false};const cut=words.slice(0,500),space=cut.lastIndexOf(" ");return{description:(space>300?cut.slice(0,space):cut).trimEnd(),shortened:true};}
const ATT="Builder-recorded practice acceptance — not an authenticated customer signature";
const pounds=(p:number)=>`${p<0?"−":""}£${(Math.abs(p)/100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
const toPence=(value:string)=>{const m=/^(\d{1,11})(?:\.(\d{0,2}))?$/u.exec(value.trim());if(!m)return null;const result=BigInt(m[1]!)*100n+BigInt((m[2]??"").padEnd(2,"0"));return result<=1_000_000_000_000n?Number(result):null;};
/** After a save the buttons under someone's finger change: Reject lands where Save was. A press this soon belongs to the old screen, so those buttons wait. */
export const SETTLE_MS=800;
/** Everything the list draws. Any difference can move Approve and Reject or change the price beside them, so any difference makes them wait. */
const drawn=(view:VariationWorkspaceResponse,proposals:Map<string,number|null>)=>JSON.stringify([view,[...proposals]]);
/** Whether a new price adds to the bill or takes off it. An extra with no price, or at £0, doesn't say which it was: null, so the builder is asked. A Final Check find is always extra work. */
const CATCH_IS_EXTRA_WORK="Nothing was saved. Final Check found this as work done and not billed, so it can only be extra work. Choose extra work, then save again.";
export const knownDirection=(current:{signedDeltaPence:number}|undefined,found:boolean):"addition"|"omission"|null=>current?.signedDeltaPence?current.signedDeltaPence<0?"omission":"addition":!current&&found?"addition":null;
export function JobVariations({jobId,legacyPricing=true,designed=false,hidden=false}:{jobId:string;legacyPricing?:boolean;designed?:boolean;/** H1 DK-07: while the panel is hidden the dictation stops its microphone but stays mounted, so unused words aren't lost. */hidden?:boolean}) {
 const [view,setView]=useState<VariationWorkspaceResponse|null>(null),[description,setDescription]=useState(""),[amount,setAmount]=useState(""),[direction,setDirection]=useState<"addition"|"omission">("addition"),[link,setLink]=useState<"new"|"existing">("new"),[notice,setNotice]=useState(""),[editing,setEditing]=useState<string|null>(null),[editAmount,setEditAmount]=useState("");
 const [busy,setBusy]=useState(false),[loadFailed,setLoadFailed]=useState(false);
 const [said,setSaid]=useState<{text:string;raw:string}|null>(null);
 const [settling,setSettling]=useState(0),[rejecting,setRejecting]=useState<string|null>(null),[priceError,setPriceError]=useState<{at:string;text:string}|null>(null);
 useEffect(()=>{if(!settling)return;const timer=setTimeout(()=>setSettling(0),SETTLE_MS);return()=>clearTimeout(timer);},[settling]);
 const writing=useRef(false),currentJob=useRef(jobId),epoch=useRef(0);
 currentJob.current=jobId;
 const shown=useRef<string|null>(null);
 const [proposals,setProposals]=useState<Map<string,number|null>>(new Map());
 const offered=useRef(new Set<string>());

 const [editRevisionId,setEditRevisionId]=useState<string|null>(null),[editDirection,setEditDirection]=useState<"addition"|"omission"|"">(""),[askDirection,setAskDirection]=useState(false);
 /** Which way a price goes is settled once, when its editor opens: known already, or asked of the builder. No later read answers for them. */
 const pinDirection=(known:"addition"|"omission"|null)=>{setEditDirection(known??"");setAskDirection(known===null);};
 const load=useCallback(async()=>{
  const request=++epoch.current;
  setLoadFailed(false);
  for(let attempt=0;attempt<10;attempt++){
   try{
    const response=await fetch(`/api/jobs/${jobId}/variations`,{cache:"no-store"});
    if(response.ok){
     const saved=variationWorkspaceResponseV1.parse(await response.json());
     if(saved.jobId!==jobId)throw new Error("WRONG_JOB_RESPONSE");
     let prices=new Map<string,number|null>();
     try{
      const reveal=await fetch(`/api/jobs/${jobId}/final-check`,{cache:"no-store"});
      if(reveal.ok)prices=catchPriceProposals(finalCheckReadV1.parse(await reveal.json()));
     }catch{ /* A refused or malformed reveal never supplies a price. */ }
     if(currentJob.current!==jobId||epoch.current!==request)return;
     // Someone else's change can move the buttons too: wait again whenever a read changes what is drawn.
     const next=drawn(saved,prices);
     if(shown.current!==null&&shown.current!==next){setRejecting(null);setSettling(n=>n+1);}
     shown.current=next;setProposals(prices);setView(saved);return;
    }
   }catch{}
   if(currentJob.current!==jobId||epoch.current!==request)return;
   await new Promise(resolve=>setTimeout(resolve,300));
  }
  if(currentJob.current===jobId&&epoch.current===request){setView(null);setProposals(new Map());setLoadFailed(true);}
 },[jobId]);
 useEffect(()=>{
  shown.current=null;setView(null);setProposals(new Map());offered.current.clear();setEditing(null);setEditAmount("");
  setDescription("");setSaid(null);setAmount("");setNotice("");setPriceError(null);setRejecting(null);setSettling(0);writing.current=false;setBusy(false);
  const changed=(event:Event)=>{if((event as CustomEvent<{jobId?:string}>).detail?.jobId===jobId&&!writing.current)void load();};
  window.addEventListener(JOB_SAVED_EVENT,changed);void load();
  return()=>{epoch.current++;window.removeEventListener(JOB_SAVED_EVENT,changed);};
 },[jobId,load]);
 useEffect(()=>{
  if(editing!==null||view?.jobId!==jobId)return;
  const draft=view.variations.find(v=>v.currentRevisionId===null&&v.revisions.length===0&&proposals.has(v.id)&&!offered.current.has(v.id));
  if(!draft)return;
  offered.current.add(draft.id);setEditing(draft.id);setEditRevisionId(null);pinDirection(knownDirection(undefined,true));
  const price=proposals.get(draft.id);setEditAmount(price==null?"":(price/100).toFixed(2));
 },[editing,view,proposals,jobId]);
 // Q144 review P1: a new dictation after each saved extra, so the next one never carries the last one's words.
 const[dictation,setDictation]=useState(0),[hearing,setHearing]=useState(false),autoFilled=useRef<string|null>(null);
 const pendingPropose=useRef<{key:string;proposalId:string;scopeItemId:string}|null>(null);
 // Hiding the panel unmounts the dictation and its unused words with it, so nothing is left waiting.
 async function command(body:unknown,afterSave?:()=>void,settled?:()=>void){
  if(writing.current)return false;
  const request=++epoch.current;
  writing.current=true;setBusy(true);setNotice("");setPriceError(null);
  try{
   const response=await fetch(`/api/jobs/${jobId}/variations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
   if(currentJob.current!==jobId||epoch.current!==request)return false;
   // H1 VR-02 (#1454 Codex P1): no failed answer proves nothing was saved. The route answers 400 when the read after a
   // committed save fails, so the ids are kept on every failure and cleared only after a confirmed save. Reusing ids
   // that never committed is harmless: the same extra is simply sent again.
   if(!response.ok){const code=await response.json().then((body:{code?:unknown})=>body?.code,()=>undefined);if(currentJob.current!==jobId||epoch.current!==request)return false;setNotice(code==="POST_LOCK_WORK_REQUIRES_LINKED_JOB"?`${LINKED_JOB_COPY}. This job's final account is completed, so new extras go on a linked job.`:code==="CATCH_IS_EXTRA_WORK"?CATCH_IS_EXTRA_WORK:"This variation could not be changed. Reload and review the current revision.");return false;}
   const saved=variationWorkspaceResponseV1.parse(await response.json());
   if(currentJob.current!==jobId||epoch.current!==request)return false;
   if(saved.jobId!==jobId)throw new Error("WRONG_JOB_RESPONSE");
   settled?.();shown.current=drawn(saved,proposals);setView(saved);setRejecting(null);setSettling(n=>n+1);
   // Clear only the submitted draft, before reopening the editor. A second
   // entry can no longer be overwritten by the first request finishing late.
   afterSave?.();return true;
  }catch{if(currentJob.current!==jobId||epoch.current!==request)return false;setNotice("The variation result is unknown. Read the saved history, or press Add extra again without changing it: the same extra is never added twice.");return false;}
  finally{if(currentJob.current===jobId&&epoch.current===request){writing.current=false;setBusy(false);}}
 }
 /** Says what is wrong beside the box it is about, and puts the cursor back in it. */
 function sayPrice(at:string,typed:string,example:string,noPrice=false){
  const why=/^\s*[-−]/u.test(typed)?" To take money off, choose Omission and enter the amount without a minus.":"";
  setPriceError({at,text:noPrice?`Nothing was saved. Enter how much this omission takes off, for example ${example}.`:`Nothing was saved. Enter pounds and pence, for example ${example}.${at==="new"?why:""}`});
  setTimeout(()=>document.getElementById(`variation-price-${at}`)?.focus(),0);
 }
 const wrongPrice=(at:string)=>priceError?.at===at?{"aria-invalid":true as const,"aria-describedby":`variation-price-error-${at}`}:{};
 const priceNote=(at:string)=>priceError?.at===at?<p id={`variation-price-error-${at}`} className={designed?"quote-notice note error":"quote-notice"} role="alert">{priceError.text}</p>:null;
 async function propose(){
  if(!view||writing.current||hearing)return;
  const price=amount===""?null:toPence(amount);
  if(amount!==""&&price===null){sayPrice("new",amount,"125.00");return;}
  // An extra saved with no price doesn't keep that it was an omission, so its later price would be added instead of taken off.
  if(direction==="omission"&&!price){sayPrice("new",amount,"125.00",true);return;}
  // H1 VR-02: the same extra keeps its ids until its outcome is known, so a press after a lost answer replays it.
  const key=JSON.stringify([jobId,link,view.parentScopeItemId,description,said?.text??null,said?.raw??null,price,direction]);
  const held=pendingPropose.current?.key===key?pendingPropose.current:null;
  const proposalId=held?.proposalId??crypto.randomUUID(),scopeItemId=held?.scopeItemId??(link==="existing"?view.parentScopeItemId:crypto.randomUUID());
  pendingPropose.current={key,proposalId,scopeItemId};
  await command({version:"variation-command.v1",action:"propose",proposalId,scopeItemId,existingScopeItemId:link==="existing"?scopeItemId:null,lineageParentScopeItemId:link==="new"?view.parentScopeItemId:null,description,captureText:description,...(said?{spoken:{text:said.text,acquisition:{contractVersion:"browser_local_dictation_v1",language:"en-GB",processLocally:true,audioUploaded:false,audioStored:false,humanEdited:said.text!==said.raw}}}:{}),price:price===null?null:{quantity:"1",unit:"item",unitRatePence:price,direction}},()=>{setDescription("");setSaid(null);setAmount("");autoFilled.current=null;setHearing(false);setDictation(n=>n+1);},()=>{if(pendingPropose.current?.key===key)pendingPropose.current=null;});
 }
 // Q144 review r3 P2: dropping the words also drops an untouched description filled from them, and the dictation's own text.
 function dropSaid(){setSaid(null);setHearing(false);if(autoFilled.current!==null&&description===autoFilled.current)setDescription("");autoFilled.current=null;setNotice("");setDictation(n=>n+1);}
 function takeSaid(text:string,raw:string){
  if(writing.current)return;
  // H1 DK-06: a refused replacement also drops an untouched description filled from earlier words; a typed or changed one stays.
  const refuse=(notice:string)=>{setSaid(null);if(autoFilled.current!==null&&description===autoFilled.current)setDescription("");autoFilled.current=null;setNotice(notice);};
  if(text.length>SAID_WORDS_LIMIT){refuse(`Those words are too long to keep with one extra (${text.length.toLocaleString("en-GB")} characters; the most is ${SAID_WORDS_LIMIT.toLocaleString("en-GB")}). Nothing was kept. Say the extra in shorter parts.`);return;}
  const filled=saidDescription(text);if(!filled.description){refuse("No words were heard for this extra.");return;}
  setSaid({text,raw});setDescription(filled.description);autoFilled.current=filled.description;
  setNotice(filled.shortened?"The description shows the start of what you said. All of your words are kept with this extra when you press Add extra.":"");
 }
 async function approve(variationId:string,revisionId:string){await command({version:"variation-command.v1",action:"approve",variationId,revisionId,approvalId:crypto.randomUUID(),attestation:ATT});}
 async function revise(variationId:string){
  const price=toPence(editAmount);
  if(price===null){sayPrice(variationId,editAmount,"150.00");return;}
  if(editDirection===""){setPriceError({at:variationId,text:"Nothing was saved. Choose whether this is extra work or an omission."});setTimeout(()=>document.getElementById(`variation-direction-${variationId}`)?.focus(),0);return;}
  if(editDirection==="omission"&&price===0){sayPrice(variationId,editAmount,"150.00",true);return;}
  await command({version:"variation-command.v1",action:"revise",variationId,revisionId:crypto.randomUUID(),expectedRevisionId:editRevisionId,description:view!.variations.find(v=>v.id===variationId)!.description,price:{quantity:"1",unit:"item",unitRatePence:price,direction:editDirection}},()=>{setEditing(null);setNotice("Changed price needs new approval");});
 }
 async function reject(variationId:string,revisionId:string){await command({version:"variation-command.v1",action:"reject",variationId,revisionId,rejectionId:crypto.randomUUID()});}
 const workspaceClass = designed ? "variation-workspace designed-variations card card-body" : "variation-workspace";
 const buttonClass = designed ? "btn" : undefined;
 const primaryClass = designed ? "btn primary" : "primary";
 if(!view||view.jobId!==jobId)return <section className={workspaceClass}><h2>Extra work and omissions</h2>{loadFailed?<><p role="alert">Variations could not load.</p><button className={buttonClass} onClick={()=>void load()}>Try variations again</button></>:<p>Loading variations…</p>}</section>;
 return <section className={workspaceClass} aria-labelledby="variations-title" aria-busy={busy}>
  <h2 id="variations-title">Extra work and omissions</h2><p>{ATT}</p><p>After approving an exact price revision, press “Update with approved extras” in Final account to include it in a new bill. The completed account stays locked.</p>
  <div className="variation-summary"><div><span>Approved additions</span><strong data-testid="approved-additions">{pounds(view.approvedAdditionsPence)}</strong></div><div><span>Approved omissions</span><strong data-testid="approved-omissions">{pounds(view.approvedOmissionsPence)}</strong></div><div><span>Pending extras</span><strong data-testid="pending-extras">{pounds(view.pendingExtrasPence)}</strong></div><div><span>Agreed price (before VAT)</span><strong data-testid="variation-baseline">{pounds(view.baselinePence)}</strong></div>{legacyPricing&&<div><span>Recovery cap</span><strong data-testid="variation-cap">{pounds(view.capPence)}</strong></div>}</div>
  <h3>Record changed work</h3>
  {/* Q144 review P2-3: outside the disabled fieldset, so Stop and Cancel still work while a save is in flight; applyDisabled blocks new starts and Use. */}
  {designed&&view.keepsSaidWords&&<LocalDictation key={dictation} hidden={hidden} onPending={setHearing} designed typedInputId="variation-description" startLabel="Say the extra" submitLabel="Add extra" applyDisabled={busy} onUse={(text,raw)=>takeSaid(text,raw)}/>}
  <fieldset disabled={busy} style={{border:0,padding:0,margin:0,minWidth:0}}>
   <section className={designed ? "variation-entry form" : "variation-entry"}>
    <label>Description<input id="variation-description" value={description} onChange={e=>setDescription(e.target.value)}/></label>{said&&<div data-testid="variation-said-pending"><p>These exact words are kept with this extra when you press Add extra: “{said.text}”. Type the price yourself; nothing is priced from what you said.</p></div>}{(said||hearing)&&<button type="button" className={buttonClass} onClick={dropSaid}>Don't keep these words</button>}{hearing&&<p data-testid="variation-said-unused">Press Use these words, or Don't keep these words, before adding this extra.</p>}
    <label>Change type<select value={direction} onChange={e=>setDirection(e.target.value as typeof direction)}><option value="addition">Extra work</option><option value="omission">Omission</option></select></label>
    <label>Which work does this change?<select aria-label="Which work does this change?" value={link} onChange={e=>setLink(e.target.value as typeof link)}><option value="new">New work</option><option value="existing">Change work already agreed</option></select></label>
    <label>{direction==="omission"?"Amount to take off (£)":"Price (£, optional)"}<input id="variation-price-new" {...wrongPrice("new")} aria-label={direction==="omission"?"Amount to take off (£)":"Variation price (£, optional)"} inputMode="decimal" value={amount} onChange={e=>{setAmount(e.target.value);setPriceError(null);}}/></label>{priceNote("new")}
    <button className={primaryClass} disabled={busy||hearing||!description.trim()} onClick={()=>void propose()}>Add extra</button>{description.trim()!==""&&amount.trim()===""&&direction==="addition"&&<p data-testid="variation-no-price">No price yet. You can add this extra now and price it before it is approved.</p>}
   </section>
   <div className="variation-list">{view.variations.map(v=>{const current=v.revisions.find(r=>r.id===v.currentRevisionId);return <article className={designed ? "card card-body" : undefined} id={`variation-${v.id}`} key={v.id} data-testid={`variation-${v.id}`}><h3>{v.description}</h3>{v.saidText!==undefined&&<p className="variation-said" data-testid={`variation-said-${v.id}`}>Said: “{v.saidText}”</p>}<details><summary>Technical details</summary><p>{v.existingScopeItemId?"Existing scope ID retained":"New linked scope ID"}: <code>{v.scopeItemId}</code></p></details>{!current&&<p>Needs a price</p>}{!current&&proposals.get(v.id)!=null&&<p>Proposed price from the evidence: {pounds(proposals.get(v.id)!)}. Check the net price and VAT treatment, then save and approve the exact revision.</p>}{v.revisions.map(r=><section key={r.id} className="variation-revision"><strong>Price revision {r.revision} · {pounds(r.signedDeltaPence)}</strong><p>{r.approved?"Approved and saved":r.rejected?"Rejected — retained in history":r.id===v.currentRevisionId?"Proposed — not billable":"Superseded revision"}</p><details><summary>Technical details</summary><p>Source: {r.source} · Actor: {r.actor}</p></details>{r.approved&&<p>{r.approvalMethod==="customer_authenticated"?"Authenticated customer approval for this exact revision":r.approvalMethod==="customer_evidence"?"Recorded customer approval evidence":ATT}</p>}</section>)}{current&&!current.approved&&!current.rejected&&<div className="variation-actions">{rejecting===current.id?<><p>Reject {pounds(current.signedDeltaPence)}? It stays in the history.</p><button className={buttonClass} disabled={settling>0} onClick={()=>void reject(v.id,current.id)}>Yes, reject it</button><button className={buttonClass} disabled={settling>0} onClick={()=>setRejecting(null)}>Keep it</button></>:<><button className={buttonClass} disabled={settling>0} onClick={()=>void approve(v.id,current.id)}>Approve this price</button><button className={buttonClass} disabled={settling>0} onClick={()=>{setRejecting(current.id);setSettling(n=>n+1);}}>Reject revision</button></>}</div>}{editing===v.id?<div className={designed ? "form" : undefined}><label>New price (£)<input id={`variation-price-${v.id}`} {...wrongPrice(v.id)} aria-label={`New price ${v.description}`} value={editAmount} onChange={e=>{setEditAmount(e.target.value);setPriceError(null);}}/></label>{askDirection&&<label>Extra work or omission?<select id={`variation-direction-${v.id}`} aria-label={`Extra work or omission ${v.description}`} value={editDirection} onChange={e=>{setEditDirection(e.target.value as typeof editDirection);setPriceError(null);}}><option value="">Choose one</option><option value="addition">Extra work</option><option value="omission">Omission</option></select></label>}{priceNote(v.id)}<button className={buttonClass} onClick={()=>void revise(v.id)}>Save new proposed revision</button></div>:null}<button className={buttonClass} onClick={()=>{if(editing===v.id)return;setEditing(v.id);pinDirection(knownDirection(current,proposals.has(v.id)));setEditRevisionId(v.currentRevisionId);setEditAmount(current?(Math.abs(current.signedDeltaPence)/100).toFixed(2):proposals.get(v.id)!=null?(proposals.get(v.id)!/100).toFixed(2):"");}}>Change price</button></article>;})}</div>
  </fieldset>
  {busy&&<p role="status">Saving variation…</p>}{notice&&<p className={designed ? "quote-notice note" : "quote-notice"} aria-live="polite">{notice}</p>}
 </section>;
}
