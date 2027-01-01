"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { useCallback, useEffect, useRef, useState } from "react";
import { isReceiptDate, parseReceiptPounds, practiceReceiptViewV1, type PracticeReceiptView } from "@jobguard/api/customer-invoice-contracts";
import { deriveJobPaymentState } from "../lib/invoice-payment-state";
import { notifyInvoiceChanged } from "./customer-payment-status";
import { PILOT_RECEIPT_WORDS, PilotReceiptPanel, beginReceiptWrite, endReceiptWrite, receiptWriteMark, type PilotRecordOutcome, type ReceiptWriteMark } from "./pilot-receipts";
const gbp=(p:number)=>`GBP ${(p/100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
// pilot (PILOT-RECEIPTS): plain wording for money already received outside the app; no practice text or ids.
type ReceiptProps={cardBalance?:number;jobId:string;invoiceId:string;onChanged:()=>void;designed?:boolean;pilot?:boolean};
export function CustomerReceipts(props:ReceiptProps) {
 return <ReceiptForm key={`${props.jobId}:${props.invoiceId}`} {...props}/>;
}
// The keyed form drops every invoice-specific field before another invoice renders.
const balanceAmount=(p:number)=>p>0?`${Math.trunc(p/100)}.${String(p%100).padStart(2,"0")}`:"";
function ReceiptForm({cardBalance,jobId,invoiceId,onChanged,designed,pilot}:ReceiptProps) {
 const [view,setView]=useState<PracticeReceiptView|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState(""),[busy,setBusy]=useState(false),[unconfirmed,setUnconfirmed]=useState(false);
 const [amount,setAmount]=useState(""),[paidOn,setPaidOn]=useState(()=>new Date().toISOString().slice(0,10)),[method,setMethod]=useState("bank_transfer"),[reference,setReference]=useState("Practice customer receipt"),[reason,setReason]=useState("Practice receipt correction");
 const [listVersion,setListVersion]=useState(0),[listMark,setListMark]=useState<ReceiptWriteMark|undefined>(undefined);
 const writing=useRef(false),active=useRef(false),sequence=useRef(0),initialised=useRef(false),uncertain=useRef(false),checkAfter=useRef(false);
 const base=`/api/jobs/${jobId}/customer-invoices/${invoiceId}/receipts`,writeKey=`${jobId}:${invoiceId}`;
 const parse=useCallback((raw:unknown)=>{
  const value=practiceReceiptViewV1.parse(raw);
  if(value.jobId!==jobId||value.invoice.id!==invoiceId)throw new Error("WRONG_RECEIPT_RESPONSE");
  return value;
 },[jobId,invoiceId]);
 const load=useCallback(async():Promise<boolean>=>{
  if(!active.current||writing.current)return false;
  const current=++sequence.current;
  const isCurrent=()=>active.current&&current===sequence.current;
  setLoading(true);setError("");
  for(let i=0;i<6;i++){
   // Round 4: the page's command count as this read starts (pilot-receipts receiptWriteMark).
   const mark=receiptWriteMark(writeKey);
   try{
    const r=await fetch(base,{cache:"no-store"});
    if(!isCurrent())return false;
    if(r.ok){
     const next=parse(await r.json());
     if(!isCurrent())return false;
     setView(next);setListVersion(v=>v+1);setListMark(mark);
     if(!initialised.current){setAmount(balanceAmount(next.invoice.balancePence));initialised.current=true;}
     setLoading(false);notifyInvoiceChanged(jobId);return true;
    }
   }catch{}
   if(!isCurrent())return false;
   await new Promise(resolve=>setTimeout(resolve,300));
   if(!isCurrent())return false;
  }
  setLoading(false);setError("Receipt history could not load. No balance has been invented.");return false;
 },[base,parse,jobId,writeKey]);
 useEffect(()=>{
  active.current=true;void load();
  return ()=>{active.current=false;sequence.current++;};
 },[load]);
 // pilot: returns this command's answer. A 2xx reply (first time or the server's replay of the same command id) is saved; a
 // 4xx is not saved; anything else is unknown and the panel keeps that exact payment to send again (outside review A8.1).
 async function submit(path:string,body:unknown):Promise<PilotRecordOutcome>{
  // In pilot a tap during a background re-read goes ahead (the command supersedes the read) rather than being dropped.
  if(!active.current||writing.current||uncertain.current||(loading&&!pilot))return "refused";
  // A command supersedes any earlier read. Reads cannot start during a write.
  const current=++sequence.current;
  const isCurrent=()=>active.current&&current===sequence.current;
  const reverse=String((body as {version?:unknown}).version).includes("reverse");
  const unknown=():PilotRecordOutcome=>{
   if(pilot){if(reverse&&isCurrent())setError(PILOT_RECEIPT_WORDS.unknown);return "unknown";}
   uncertain.current=true;setUnconfirmed(true);setError("The result is unknown. Check saved receipt history; do not record the same payment again.");return "unknown";
  };
  writing.current=true;setBusy(true);setError("");
  let outcome:PilotRecordOutcome="unknown";
  // Counted for the whole page until its answer is in, even if this panel closes meanwhile (round 4).
  let ended=false;const end=()=>{if(!ended){ended=true;endReceiptWrite(writeKey);}};
  const before=receiptWriteMark(writeKey);
  beginReceiptWrite(writeKey);
  try{
   const response=await fetch(path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
   if(response.status>=500||!response.ok&&response.status<400)return outcome=unknown();
   if(!response.ok){
    outcome="refused";
    // Refused: nothing was saved, so the list on screen still holds if no other command ran meanwhile.
    end();const now=receiptWriteMark(writeKey);
    if(!isCurrent())return outcome;
    if(now.seq===before.seq+2&&now.inflight===before.inflight)setListMark(m=>m&&m.seq===before.seq?now:m);
    if(pilot)setError(response.status===409?PILOT_RECEIPT_WORDS.conflict:PILOT_RECEIPT_WORDS.refused);
    else setError(response.status===409?"This receipt command conflicts with saved history. Refresh and review it.":"The receipt request was refused. Check the amount, date, reference and saved invoice.");
    return outcome;
   }
   // pilot: a 2xx is this command saved even if its body can't be read (the list is re-read after).
   if(pilot)outcome="saved";
   let next:PracticeReceiptView;
   try{next=parse(await response.json());}catch(error){if(!pilot)throw error;if(isCurrent()){checkAfter.current=true;notifyInvoiceChanged(jobId);onChanged();}return outcome;}
   end();const mark=receiptWriteMark(writeKey);
   if(!isCurrent())return outcome;
   outcome="saved";
   setView(next);setListVersion(v=>v+1);setListMark(mark);setAmount(balanceAmount(next.invoice.balancePence));initialised.current=true;
   const cleared = path === base && view && view.invoice.balancePence > 0 && next.invoice.balancePence === 0;
   notifyInvoiceChanged(jobId, cleared ? invoiceId : undefined);onChanged();
   return outcome;
  }catch{
   return outcome=unknown();
  }finally{end();if(isCurrent()){writing.current=false;setBusy(false);setLoading(false);if(checkAfter.current){checkAfter.current=false;void load();}}}
 }
 async function record(){
  const amountPence=parseReceiptPounds(amount);
  if(amountPence===null||!isReceiptDate(paidOn)||reference.trim().length<1||reference.trim().length>120){setError("Enter a positive amount in pounds, a valid payment date and a reference of up to 120 characters.");return;}
  await submit(base,{version:"practice-customer-receipt.record.v1",commandId:crypto.randomUUID(),paidOn,amountPence,method,reference});
 }
 async function reverse(paymentId:string){
  if(reason.trim().length<3||reason.trim().length>240){setError("Give a correction reason of 3 to 240 characters.");return;}
  await submit(`${base}/reversals`,{version:"practice-customer-receipt.reverse.v1",commandId:crypto.randomUUID(),paymentId,reason});
 }
 const heading=pilot?PILOT_RECEIPT_WORDS.heading:"Record a customer receipt";
 if(loading&&!view)return <section aria-live="polite"><h4>{heading}</h4><p>{pilot?"Loading payments…":"Loading customer receipts…"}</p></section>;
 if(!view)return <section role="alert"><h4>{heading}</h4><p>{pilot?PILOT_RECEIPT_WORDS.loadFailed:error}</p><button className={designed ? "btn" : undefined} onClick={()=>void load()}>Try receipt history again</button></section>;
 if(pilot)return <PilotReceiptPanel cardBalance={cardBalance} pendingKey={`${jobId}:${invoiceId}`} balancePence={view.invoice.balancePence} designed={designed} busy={busy} refreshing={loading} error={error} listVersion={listVersion} listMark={listMark}
  receipts={view.receipts.map(p=>({id:p.id,paidOn:p.paidOn,amountPence:p.amountPence,method:p.method,reference:p.reference,reversed:p.reversal!==null,reversalReason:p.reversal?.reason}))}
  onRecord={entry=>submit(base,{version:"practice-customer-receipt.record.v1",...entry})}
  onUndo={entry=>submit(`${base}/reversals`,{version:"practice-customer-receipt.reverse.v1",...entry})}
  onCheckAgain={load}/>;
 const status=deriveJobPaymentState([view.invoice]);
 const disabled=busy||loading||unconfirmed;
 return <section className="customer-receipts" aria-label="Customer receipts and balance history" aria-busy={busy||loading}>
  <h4>Record a customer receipt</h4>
  <p>Recorded by you in the practice sandbox — not bank-confirmed</p>
  <p>Manual receipts never become bank landings or platform settlements.</p>
  <fieldset disabled={disabled} style={{border:0,padding:0,margin:0,minWidth:0}}>
   <legend>Fictional receipt details</legend>
   <label>Amount (GBP)<input data-testid="uiwire12-receipt-amount" inputMode="decimal" maxLength={14} value={amount} onChange={e=>setAmount(e.target.value)}/></label>
   <label>Payment date<input data-testid="uiwire12-receipt-date" type="date" min="0001-01-01" max="9999-12-31" value={paidOn} onChange={e=>setPaidOn(e.target.value)}/></label>
   <label>Method<select data-testid="uiwire12-receipt-method" value={method} onChange={e=>setMethod(e.target.value)}><option value="bank_transfer">Bank transfer</option><option value="cash">Cash</option><option value="card_elsewhere">Card elsewhere</option><option value="cheque">Cheque</option><option value="other">Other</option></select></label>
   <label>Reference<input data-testid="uiwire12-receipt-reference" value={reference} maxLength={120} onChange={e=>setReference(e.target.value)}/></label>
   <button className={designed ? "btn primary" : "primary"} disabled={disabled} onClick={()=>void record()}>Record practice receipt</button>
  </fieldset>
  <dl><div><dt>Customer payment status</dt><dd data-testid="customer-payment-status">{status.paymentStatus}</dd></div><div><dt>Customer credit</dt><dd data-testid="customer-credit">{gbp(view.invoice.customerCreditPence)}</dd></div><div><dt>Eligible recovery principal</dt><dd data-testid="eligible-recovery-principal">{gbp(view.eligibleRecoveryPrincipalPence)}</dd></div><div><dt>Base credit</dt><dd data-testid="uiwire12-base-credit">{gbp(view.baseCreditPence)}</dd></div></dl>
  <h5>Balance history</h5>
  {view.receipts.length===0&&<p>No customer receipts recorded.</p>}
  {view.receipts.some(p=>!p.reversal)&&<label>Correction reason<input data-testid="uiwire12-reversal-reason" maxLength={240} disabled={disabled} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
  {view.receipts.map(p=><article key={p.id} data-testid="uiwire12-receipt-history"><p>{p.paidOn} · {gbp(p.amountPence)} · {p.method} · {p.reference}</p><p>Receipt <code>{p.id}</code></p>{p.reversal?<p>Reversed: {p.reversal.reason} · {p.reversal.reversedAt} · <code>{p.reversal.id}</code></p>:<button className={designed ? "btn" : undefined} disabled={disabled} onClick={()=>void reverse(p.id)}>Reverse this receipt</button>}</article>)}
  {unconfirmed&&<p role="alert">Further receipt changes are paused because the last result is unknown. Read the saved history before leaving this page.</p>}
  <button className={designed ? "btn" : undefined} type="button" disabled={busy||loading} onClick={()=>void load()}>Refresh receipt history</button>
  {error&&<p role="alert">{error}</p>}
 </section>;
}
