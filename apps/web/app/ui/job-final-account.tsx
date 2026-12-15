"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";
import{useCallback,useEffect,useRef,useState,type ReactNode}from"react";import{finalAccountResponseV1,type FinalAccountResponse}from"@jobguard/api/final-account-contracts";
import { FinalAccountLock } from "./final-account-lock";
import { closeOutCommandPath, closeOutReadPath, finalAccountFromCloseOut, useV2CloseOut, v2CloseOutMessage } from "./close-out-route";
import{CustomerInvoices}from"./customer-invoices";
const pounds=(p:number)=>`${p<0?"−":""}£${(Math.abs(p)/100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
export function JobFinalAccount({jobId,beforeInvoices,designed=false,hideMoneyLink=false}:{jobId:string;beforeInvoices?:ReactNode;designed?:boolean;hideMoneyLink?:boolean}){const[view,setView]=useState<FinalAccountResponse|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState(false),[notice,setNotice]=useState("");const buildingRef=useRef(false),currentJob=useRef(jobId),epoch=useRef(0);currentJob.current=jobId;const v2=useV2CloseOut();const[building,setBuilding]=useState(false);const load=useCallback(async()=>{const request=++epoch.current;setLoading(true);setError(false);for(let attempt=0;attempt<6;attempt++){try{const response=await fetch(closeOutReadPath(jobId,v2,"final-account"),{cache:"no-store"});if(response.ok){const raw=await response.json();const saved=finalAccountResponseV1.parse(v2?finalAccountFromCloseOut(raw):raw);if(currentJob.current!==jobId||epoch.current!==request)return;if(saved.jobId!==jobId)throw new Error("WRONG_JOB_RESPONSE");setView(saved);setLoading(false);return}}catch{}if(currentJob.current!==jobId||epoch.current!==request)return;await new Promise(resolve=>setTimeout(resolve,300))}setError(true);setLoading(false)},[jobId,v2]);useEffect(()=>{setView(null);buildingRef.current=false;setBuilding(false);setNotice("");void load();return()=>{epoch.current++;}},[load]);async function build(){
 if(buildingRef.current)return;
 const request=++epoch.current;
 buildingRef.current=true;
 setBuilding(true);
 setNotice("");
 try{
  const response=await fetch(closeOutCommandPath(jobId,v2,"final-account"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"final-account.assemble.v1",commandId:crypto.randomUUID(),expectedRevision:view?.account?.revision??0})});
  if(currentJob.current!==jobId||epoch.current!==request)return;
  if(response.status===409){
   const conflict=await response.json();
   if(currentJob.current!==jobId||epoch.current!==request)return;
   setNotice(conflict.code==="STALE_FINAL_ACCOUNT_REVISION"
    ?"A final account build is already in progress or has completed. Reload before building again."
    :"The approved sources changed. Reload and rebuild the final account.");
   return;
  }
  if(!response.ok){
   const code=v2?String((await response.json().catch(()=>({}))).code??""):"";
   if(currentJob.current!==jobId||epoch.current!==request)return;
   setNotice(v2CloseOutMessage(code)??"The final account could not be built. Your accepted history was not changed.");return}
  const saved=finalAccountResponseV1.parse(await response.json());
  if(currentJob.current!==jobId||epoch.current!==request)return;
  if(saved.jobId!==jobId)throw new Error("WRONG_JOB_RESPONSE");
  setView(saved);
  setNotice("Final account rebuilt from accepted history and approved changes.");
 }catch{
  if(currentJob.current!==jobId||epoch.current!==request)return;
  setNotice("The final account could not be built. Try loading it again before rebuilding.");
 }finally{
  if(currentJob.current===jobId&&epoch.current===request){buildingRef.current=false;setBuilding(false);}
 }
}if(loading)return <><section className={designed ? "job-final-account card card-body designed-final-account" : "job-final-account"} aria-live="polite"><h2>Final account</h2><p>Loading accepted history…</p></section>{beforeInvoices}</>;if(error)return <><section className={designed ? "job-final-account card card-body designed-final-account" : "job-final-account"} role="alert"><h2>Final account unavailable</h2><p>Your accepted history is safe. Try loading it again.</p><button className={designed ? "btn" : undefined} onClick={()=>void load()}>Try final account again</button></section>{beforeInvoices}</>;const account=view?.account,baseline=account?.lines.filter(x=>x.kind==="baseline").reduce((n,x)=>n+x.netPence,0)??0,variation=account?.lines.filter(x=>x.kind==="variation").reduce((n,x)=>n+x.netPence,0)??0;return <section className={designed ? "job-final-account card card-body designed-final-account" : "job-final-account"} aria-labelledby="final-account-title"><h2 id="final-account-title">Final account</h2><p>Accepted quote lines and exact approved changes are reused. Today’s working scope cannot replace commercial history.</p><p>After saving and approving a found extra’s exact price, press “Rebuild from approved sources”. This creates a later account for the supplementary bill and preserves the completed account.</p><button className={designed ? "btn primary" : "primary"} disabled={building} aria-busy={building} onClick={()=>void build()}>{account?"Rebuild from approved sources":"Build final account"}</button>{account&&<><div className="variation-summary"><div><span>Accepted baseline</span><strong data-testid="final-baseline">{pounds(baseline)}</strong></div><div><span>Approved variation net</span><strong data-testid="final-variation-net">{pounds(variation)}</strong></div><div><span>Final net</span><strong data-testid="final-net">{pounds(account.totals.net.pence)}</strong></div><div><span>Reference VAT · 20%</span><strong data-testid="final-vat">{pounds(account.totals.tax.pence)}</strong></div><div><span>Final gross</span><strong data-testid="final-gross">{pounds(account.totals.total.pence)}</strong></div></div><p>Draft revision {account.revision} · Source manifest <code data-testid="final-source-hash">{account.sourceHash}</code></p><section aria-label="Included commercial sources"><h3>Included accepted and approved work</h3>{account.lines.map(line=><details key={`${line.kind}-${line.sourceId}`}><summary>{line.description} · {pounds(line.netPence)}</summary><p>Scope <code>{line.scopeItemId}</code></p><p>{line.kind==="baseline"?"Accepted quote":"Approved variation"} revision <code>{line.commercialRevisionId}</code></p>{line.approvalId&&<p>Approval <code>{line.approvalId}</code></p>}</details>)}</section><section aria-label="Not included — approval needed"><h3>Not included — approval needed</h3>{account.pending.length===0?<p>No pending priced extras.</p>:account.pending.map(line=><p key={line.sourceId}>{line.description} · {pounds(line.netPence)}</p>)}</section><section aria-label="Builder’s statement"><h3>Builder’s statement</h3>{account.proofStatement?<p>Does this job include electrical work? {account.proofStatement.includesElectricalWork?"Yes":"No"}<br/>Membership <span style={{overflowWrap:"anywhere"}}>{account.proofStatement.membershipId}</span><br/>Server time {account.proofStatement.recordedAt}</p>:<p>No statement recorded</p>}</section><section aria-label="Exact proof sources"><h3>Proof sources</h3>{account.proof.map(item=><details key={item.evidenceId}><summary>{item.evidenceType}</summary><p>Scope <code>{item.scopeItemId}</code> · Evidence version <code>{item.objectVersionId}</code></p></details>)}</section>{account.issueBlocked&&<p role="alert">Finish the required proof before issuing this bill</p>}</>}{beforeInvoices}{account&&<>{!designed && <CustomerInvoices jobId={jobId} finalAccount={account}/>}<FinalAccountLock jobId={jobId} account={account} designed={designed} hideMoneyLink={hideMoneyLink} onChanged={load} onRebuild={build}/>{designed&&!hideMoneyLink&&<p><a className="btn" href={`/jobs/${jobId}/money#customer-invoices`}>Open invoices and payments in Money</a></p>}</>}{notice&&<p className="quote-notice" role="status">{notice}</p>}</section>}
