"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";
import * as React from "react";
import{useCallback,useEffect,useState}from"react";import{practiceCreditViewV1,type PracticeCreditView}from"@jobguard/api/customer-invoice-contracts";
const gbp=(p:number)=>`${p<0?"−":""}GBP ${(Math.abs(p)/100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`;const pence=(s:string)=>{const m=/^(\d{1,10})(?:\.(\d{0,2}))?$/u.exec(s.trim());return m?Number(m[1])*100+Number((m[2]??"").padEnd(2,"0")):null};
export function CustomerCreditNotes({jobId,invoiceId,onChanged}:{jobId:string;invoiceId:string;onChanged:()=>void}){const[view,setView]=useState<PracticeCreditView|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState(""),[amount,setAmount]=useState("100.00"),[reason,setReason]=useState("Practice invoice correction"),[preview,setPreview]=useState<any>(null),[busy,setBusy]=useState(false);const base=`/api/jobs/${jobId}/customer-invoices/${invoiceId}/credit-notes`,load=useCallback(async()=>{setLoading(true);for(let i=0;i<5;i++){try{const r=await fetch(base,{cache:"no-store"});if(r.ok){setView(practiceCreditViewV1.parse(await r.json()));setLoading(false);return}}catch{}await new Promise(x=>setTimeout(x,250))}setError("Correction history could not load.");setLoading(false)},[base]);useEffect(()=>{void load()},[load]);async function makePreview(){const netPence=pence(amount);if(netPence===null){setError("Enter pounds and pence, for example 100.00.");return}setBusy(true);setError("");const r=await fetch(`${base}/preview`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-credit-note.preview.v1",netPence,reason})});if(r.ok)setPreview(await r.json());else setError(r.status===409?"This correction exceeds the remaining creditable amount.":"The correction preview could not be built.");setBusy(false)}async function approve(){setBusy(true);setError("");const r=await fetch(base,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-credit-note.issue.v1",commandId:crypto.randomUUID(),netPence:-preview.netPence,reason,previewHash:preview.previewHash})});if(r.ok){setView(practiceCreditViewV1.parse(await r.json()));setPreview(null);onChanged()}else setError(r.status===409?"This preview is stale. Preview the remaining amount again.":"The credit note was not approved.");setBusy(false)}if(loading)return <section aria-live="polite"><h4>Invoice correction</h4><p>Loading correction history…</p></section>;if(!view)return <section role="alert"><p>{error}</p><button onClick={()=>void load()}>Try correction history again</button></section>;return <section aria-label="Invoice correction"><h4>Correct this invoice</h4><p>Preview an exact synthetic correction. Nothing is sent, charged or paid out.</p><label>Credit net (GBP)<input data-testid="uiwire11-credit-net-input" inputMode="decimal" value={amount} onChange={e=>{setAmount(e.target.value);setPreview(null)}}/></label><label>Correction reason<input data-testid="uiwire11-credit-reason-input" value={reason} onChange={e=>{setReason(e.target.value);setPreview(null)}}/></label><button disabled={busy} onClick={()=>void makePreview()}>Preview credit note</button>{preview&&<section aria-label="Credit note preview"><h5>Correction preview</h5><p>Corrects {preview.invoiceNumber}</p><dl><div><dt>Net correction</dt><dd>{gbp(preview.netPence)}</dd></div><div><dt>VAT correction</dt><dd>{gbp(preview.taxPence)}</dd></div><div><dt>Gross credit</dt><dd data-testid="uiwire11-preview-gross">{gbp(preview.totalPence)}</dd></div></dl><button className="primary" disabled={busy} onClick={()=>void approve()}>Approve this credit note</button></section>}{view.credits.map(c=><article key={c.id}><h5>{c.number}</h5><p>Corrects {view.invoice.number}</p><p data-testid="credit-note-gross">{gbp(-c.totalPence)}</p><p>Approved correction · {c.reason}</p><p>Immutable artifact hash <code data-testid="uiwire11-credit-hash">{c.pdfSha256}</code></p></article>)}{view.invoice.customerCreditPence>0&&<p data-testid="uiwire11-customer-credit">Customer credit / refund due: {gbp(view.invoice.customerCreditPence)} — not paid out</p>}{error&&<p role="alert">{error}</p>}</section>}

const plain=(p:number)=>`£${(Math.abs(p)/100).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
/** CREDIT-NOTE A (pilot): a real credit note against an issued final invoice or invoice for extra work. Plain words, £,
 * no practice wording or hashes; the credit note is frozen as a plain document the builder downloads and hands over. */
export function PilotCreditNotes({jobId,invoiceId,invoiceNumber,customerCreditPence,designed=false,onChanged}:{customerCreditPence?:number;jobId:string;invoiceId:string;invoiceNumber:string;designed?:boolean;onChanged:()=>void}){
 const[view,setView]=useState<PracticeCreditView|null>(null),[error,setError]=useState(""),[open,setOpen]=useState(false),[amount,setAmount]=useState(""),[reason,setReason]=useState(""),[preview,setPreview]=useState<any>(null),[busy,setBusy]=useState(false);
 const base=`/api/jobs/${jobId}/customer-invoices/${invoiceId}/credit-notes`;
 const load=useCallback(async()=>{try{const r=await fetch(base,{cache:"no-store"});if(r.ok){setView(practiceCreditViewV1.parse(await r.json()));return}}catch{}setError("The credit notes for this invoice could not load. Reload the page to try again.")},[base]);
 useEffect(()=>{void load()},[load]);
 const said=async(r:Response,fallback:string)=>{const body=await r.json().catch(()=>null) as {reason?:string;code?:string}|null;
  if(body?.reason)return body.reason;
  if(body?.code==="CREDIT_EXCEEDS_AVAILABLE_AMOUNT")return "That's more than is left to credit on this invoice. Enter a smaller amount.";
  if(body?.code==="STALE_CREDIT_PREVIEW")return "This invoice changed since the preview. Preview the credit note again.";
  return fallback};
 async function makePreview(){const netPence=pence(amount);
  if(netPence===null||netPence<=0){setError("Enter the amount to take off in pounds and pence, for example 100.00.");return}
  if(reason.trim().length<3){setError("Say why the invoice is being corrected, so the credit note can show it.");return}
  setBusy(true);setError("");setPreview(null);
  const r=await fetch(`${base}/preview`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-credit-note.preview.v1",netPence,reason:reason.trim()})});
  if(r.ok)setPreview(await r.json());else setError(await said(r,"The credit note preview couldn't be worked out. Nothing was issued. Check the amount and try again."));setBusy(false)}
 async function issue(){if(!preview)return;setBusy(true);setError("");
  const r=await fetch(base,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-credit-note.issue.v1",commandId:crypto.randomUUID(),netPence:-preview.netPence,reason:reason.trim(),previewHash:preview.previewHash})});
  if(r.ok){setView(practiceCreditViewV1.parse(await r.json()));setPreview(null);setAmount("");setReason("");setOpen(false);onChanged()}
  else{setError(await said(r,"We couldn't tell whether the credit note was issued. Reload the page to see the saved credit notes before trying again."));void load()}
  setBusy(false)}
 return <section aria-label={`Credit notes for invoice ${invoiceNumber}`} data-testid="pilot-credit-notes">
  {view?.credits.map(c=><article key={c.id} data-testid="pilot-credit-note"><h4>Credit note {c.number}</h4><p>Corrects invoice {invoiceNumber}. Reason: {c.reason}</p>
   <p>Total credited <span data-testid="pilot-credit-total">{plain(c.totalPence)}</span></p>
   <a className={designed?"btn":undefined} href={`/api/jobs/${jobId}/customer-invoices/${c.id}`} download={`Credit note ${c.number}.pdf`}>Download credit note PDF</a></article>)}
  {customerCreditPence!==undefined&&customerCreditPence>0&&<p data-testid="pilot-customer-credit">The customer has paid {plain(customerCreditPence)} more than this invoice now comes to. Pay it back to them yourself: Complete Works doesn't move money.</p>}
  {!open?<button type="button" className={designed?"btn":undefined} onClick={()=>{setOpen(true);setError("")}}>Correct this invoice with a credit note</button>
  :<div><p>A credit note takes an amount off invoice {invoiceNumber}. The invoice itself stays as it was issued.</p>
   <label>Amount to take off, before any VAT (£)<input data-testid="pilot-credit-net" inputMode="decimal" value={amount} onChange={e=>{setAmount(e.target.value);setPreview(null)}}/></label>
   <label>Why it's being corrected<input data-testid="pilot-credit-reason" maxLength={240} value={reason} onChange={e=>{setReason(e.target.value);setPreview(null)}}/></label>
   <button type="button" className={designed?"btn":undefined} disabled={busy} onClick={()=>void makePreview()}>Preview the credit note</button>
   <button type="button" className={designed?"btn":undefined} disabled={busy} onClick={()=>{setOpen(false);setPreview(null);setError("")}}>Cancel</button>
   {preview&&<section aria-label="Credit note preview"><p>Credit note for invoice {preview.invoiceNumber}</p><dl>
    <div><dt>Taken off, before VAT</dt><dd>{plain(preview.netPence)}</dd></div><div><dt>VAT taken off</dt><dd>{plain(preview.taxPence)}</dd></div>
    <div><dt>Total credited</dt><dd data-testid="pilot-credit-preview-total">{plain(preview.totalPence)}</dd></div></dl>
    <button type="button" className={designed?"btn primary":"primary"} disabled={busy} onClick={()=>void issue()}>Issue this credit note</button></section>}</div>}
  {busy&&<p role="status">Working on it. Wait for the saved result before continuing.</p>}
  {error&&<p role="alert">{error}</p>}
 </section>}
