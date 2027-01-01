"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { BRAND_NAME } from "../brand";
import {FirmProfileLink,FirmTradingName} from "../firm-details/firm-details";
import { PreventionChecks } from "./prevention-checks";
import{JobVariations}from"./job-variations";import{ownEntry}from"./review-pricing";
import { WatchdogPanel } from "./watchdog-panel";
import{ProofStage}from"./proof-stage";
import{RecoveryGuard}from"./recovery-guard";
import {useEffect,useMemo,useRef,useState,type ReactNode}from"react";import{acceptanceLabel,evaluateDraftQuote,M1_QUOTE_POLICY,roomTotalPriceWording,type QuoteLine}from"@jobguard/core";import{practiceActivationResponseV1,quoteWorkspaceResponseV1}from"@jobguard/api/quote-contracts";import{quoteVatInput,stampTreatment,taxPolicyText}from"./quote-vat-mode";import{QuoteVatQuestion}from"./quote-vat-question";
import { JobFinalAccount } from "./job-final-account";
import { PracticeOnly, pilotModeNow } from "./pilot-mode";
import { PilotQuoteSend } from "./pilot-quote-send";
import { V2QuotePrompts } from "./v2-quote-prompts-panel";
import { V2PriceBookFill } from "./v2-price-book-fill";
import { afterEdit, fillLands } from "./v2-price-book-fill-model";
// V2-C6
import { V2QuoteAddLine, postAddLine } from "./v2-quote-add-line-panel";
import { afterSaveLines, withAddedScope } from "./v2-quote-add-line";
// Inlined at build time only by the V2 launcher (next.config.mjs), as the prompts are.
const v2AddLine=process.env.NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS==="1";
import { CustomerPaymentStatus } from "./customer-payment-status";
import { editorRoomTotal, QuoteLinesByRoom, quoteSectionsFor, roomGroups, savedLayout, type RoomMode } from "./quote-rooms";
import { confirmsAcceptance, quoteAcceptanceReadV1, type PendingAcceptance, type QuoteAcceptanceRead } from "./quote-acceptance-read";
import { PRACTICE_SEND_NOTE, usePracticeJob } from "./practice-job-context";
import { takeStraight } from "./straight-quote";
type Source={id:string;scopeItemId:string;description:string;quantity:string;unit:string;rate:number|null;origin:"proposal"|"human";status:string;reason:string;category:string;room?:string|null};
const revisionId=(id:string)=>id;
function initialLines(source:Source[]):QuoteLine[]{return source.filter(x=>x.status==="accepted").map(x=>({id:crypto.randomUUID(),scopeItemId:x.scopeItemId,scopeRevisionId:revisionId(x.scopeItemId),description:x.description,origin:x.origin==="human"?"human":"captured",included:x.status!=="dismissed",exclusionReason:x.status==="dismissed"?(x.reason||"Excluded during scope review"):null,quantity:x.quantity||null,unit:x.unit||null,unitRatePence:x.rate,discountPercent:"0",taxTreatment:"standard_rate_20",rateProvenance:x.rate===null?null:"entered",category:x.category||null,region:null}));}
const PARTIES_CHANGED="The customer or site changed. Preview and approve it again.";
function poundsToPence(value:string):number|null{if(!/^(?:0|[1-9]\d*)(?:\.\d{0,2})?$/.test(value))return null;const[a,b=""]=value.split(".");const result=BigInt(a!)*100n+BigInt(b.padEnd(2,"0"));return result<=1000000000000n?Number(result):null;}
function deliveryNotice(status:string){
 if(status==="simulated_delivery")return "Simulated delivery — nothing real was sent.";
 if(status==="queued")return "The exact quote is queued only for the deterministic fake worker. Nothing was sent.";
 if(status==="outcome_unknown")return "Delivery outcome unknown — check and reconcile before continuing.";
 return "Delivery has not completed — check the saved delivery before continuing.";
}
/**
 * QJ-04: start the quote editor's four reads together. An unused read's failure is handled here, so it never surfaces
 * as an unhandled rejection; the editor awaits the reads in order under its latest-load guard.
 */
export function startQuoteReads(jobId: string, get: (path: string, init: RequestInit) => Promise<Response> = fetch) {
  const read = (path: string) => { const pending = get(`/api/jobs/${jobId}/${path}`, { cache: "no-store" }); pending.then(undefined, () => {}); return pending; };
  return { quoteRead: read("quotes"), activationRead: read("quotes/activation"), deliveryRead: read("quotes/delivery"), acceptanceRead: read("quotes/acceptance") };
}
function pounds(pence:number){const absolute=Math.abs(pence),whole=String(Math.floor(absolute/100)).replace(/\B(?=(\d{3})+(?!\d))/gu,","),minor=String(absolute%100).padStart(2,"0");return`${pence<0?"-":""}£${whole}.${minor}`;}
/** A typed recipient that can't be an email address: the draft save doesn't keep it and the preview refuses it, so say so beside the box. */
// Outside review A9.8: the domain must be dot-separated labels of letters, digits and inner hyphens (no "..", no leading "-").
const EMAIL_SHAPE=/^[^\s@]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u;
export function recipientProblem(value:string):string|null{const v=value.trim();return v&&!EMAIL_SHAPE.test(v)?`"${v}" isn't an email address. Correct it here before you preview or send the quote.`:null;}
export function QuoteEditor({jobId,source,questions,back,onCommitted,sectionNavigationKey,readOnly=false,hidden=false,designed=false,proofStage=<WatchdogPanel disableControls={false}><ProofStage designed={designed} jobId={jobId}/></WatchdogPanel>,beforeProof,beforeInvoices,finalAccount=<JobFinalAccount jobId={jobId} beforeInvoices={beforeInvoices} designed={designed}/>,practiceTools=<PreventionChecks jobId={jobId}/>}:{jobId:string;source:Source[];questions:string[];back:()=>void;onCommitted?:()=>Promise<void>;sectionNavigationKey?:string|undefined;readOnly?:boolean;hidden?:boolean;designed?:boolean;proofStage?:ReactNode;beforeProof?:ReactNode;beforeInvoices?:ReactNode;finalAccount?:ReactNode;practiceTools?:ReactNode}){
 // V2-SQ-I-1: the designed look (copied from #918), classes only. designed=false keeps today's markup.
 const buttonClass=designed?"btn":undefined,primaryClass=designed?"btn primary":"primary",designedCard=(plain:string)=>designed?`${plain} card card-body`:plain;
 const customerEdited=useRef(false);
 // CW-22: on the firm's practice job, a note replaces sending and the customer link.
 const practiceJob=usePracticeJob();
 const [partiesReady,setPartiesReady]=useState(false);
 const [bindingId,setBindingId]=useState<string|null>(null);
 useEffect(()=>{
  const load=async()=>{
   try{
    const r=await fetch(`/api/jobs/${jobId}/parties`,{cache:"no-store"});
    const v=await r.json();
    if(!currentJob())return;
    const savedCustomer=r.ok?v.current?.customer:null;
    setPartiesReady(r.ok&&!!v.current);setPartiesCheckedFor(jobId);
    setBindingId(r.ok?(v.currentIds?.bindingId??null):null);
    setHasSavedCustomerEmail(Boolean(savedCustomer?.email));
    if(!customerEdited.current)setCustomer(savedCustomer?.name||"Synthetic Customer");
    if(savedCustomer?.email&&!recipientEdited.current)setRecipient(savedCustomer.email);
   }catch{
    if(!currentJob())return;
    setPartiesReady(false);setPartiesCheckedFor(jobId);
   }
  };
  void load();
  const changed=()=>void load();
  window.addEventListener("job-parties-saved",changed);
  return()=>window.removeEventListener("job-parties-saved",changed);
 },[jobId]);
const[saving,setSaving]=useState(false);const savingRef=useRef(false);const[previewing,setPreviewing]=useState(false);const previewingRef=useRef(false);const[quoteReady,setQuoteReady]=useState(false);const[draftId,setDraftId]=useState(()=>crypto.randomUUID());const[revision,setRevision]=useState(0);const[notice,setNotice]=useState("");const[history,setHistory]=useState<Array<{revision:number;netPence:number}>>([]);const[lines,setLines]=useState<QuoteLine[]>(()=>initialLines(source));const[blocking,setBlocking]=useState(questions);const[recipient,setRecipient]=useState("practice-customer@example.invalid");const[preview,setPreview]=useState<{frozenLines:number|null;frozenTotalPence:number|null;version:number;reference?:string;signature:string;documentId:string;hash:string;bindingId:string|null;partyName:string;issuerName:string}|null>(null);const[delivery,setDelivery]=useState("not_issued");const[staleApproval,setStaleApproval]=useState(false);const[acceptance,setAcceptance]=useState<any>(null);const[acceptanceView,setAcceptanceView]=useState<any>(null);const[customer,setCustomer]=useState("Synthetic Customer");const[method,setMethod]=useState("email");const[acceptedDate,setAcceptedDate]=useState(()=>{const today=new Date();return`${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,"0")}-${String(today.getDate()).padStart(2,"0")}`;});const[acceptanceEvents,setAcceptanceEvents]=useState<string[]>([]);const[activation,setActivation]=useState<any>(null);const[legacyPricing,setLegacyPricing]=useState(false);const[activationTerms,setActivationTerms]=useState<any>(null);const[activationScenario,setActivationScenario]=useState<"no_charge"|"simulated_base_obligation">("no_charge");const live=activation!==null;
// V2-SQ-E: rooms come from the review (the source); the editor picks each room's display. Only shown where the server keeps the layout.
const[roomLayout,setRoomLayout]=useState(false);const[previewRooms,setPreviewRooms]=useState<any>(null);const[saved,setSaved]=useState<ReturnType<typeof savedLayout>&{flat?:boolean}>(()=>savedLayout(undefined));const[roomModes,setRoomModes]=useState<Record<string,RoomMode>>({});
const roomOf=useMemo(()=>({...saved.roomOf,...Object.fromEntries(source.filter(x=>x.room).map(x=>[x.scopeItemId,x.room!]))}),[saved,source]);
const flatKept=saved.flat===true&&Object.keys(roomModes).length===0;const sections=roomLayout&&!flatKept?quoteSectionsFor(lines,roomOf,{...saved.modes,...roomModes}):undefined;const priceWording=roomTotalPriceWording(lines.filter(x=>x.included),sections);/* #1132 review: a one-total room must not state a line price in its wording. */const[rewording,setRewording]=useState<string[]>([]);/* #1132 review: rows the builder chose to reword for the customer after scope was confirmed; they stay open until saved. */const rewordRows=lines.filter(x=>rewording.includes(x.id));
const applySaved=(value:Parameters<typeof savedLayout>[0],revisionSaved=true)=>{setSaved({...savedLayout(value),flat:revisionSaved&&!value});/* Fourth desktop review P1-4: a revision saved without rooms (an older or flat quote) reopens flat until the builder chooses a room layout. */setRoomModes({});setSavedSections(JSON.stringify(value??null));};
const[savedSections,setSavedSections]=useState("null");/* CW-11c outside review: the job's VAT mode the server names (V2); main names none. */const[jobTreatment,setJobTreatment]=useState<string|undefined>(undefined);const[vatQuestion,setVatQuestion]=useState(false);const layoutUnsaved=roomLayout&&JSON.stringify(sections??null)!==savedSections;const result=useMemo(()=>evaluateDraftQuote({currency:"GBP",taxPolicyVersion:M1_QUOTE_POLICY.taxPolicyVersion,...quoteVatInput(lines,jobTreatment),blockingQuestions:blocking}),[lines,blocking,jobTreatment]);const update=(id:string,patch:Partial<QuoteLine>)=>setLines(all=>all.map(x=>x.id===id?{...x,...afterEdit(x,patch)}:x));const[bookNames,setBookNames]=useState<Record<string,string>>({});const[filling,setFilling]=useState(false);useEffect(() => {
    async function loadQuote() {
      // QE-01: only the latest load of this job may set lines, so an older overlapping load cannot replace a line
      // the add box recovered after the newer one finished.
      const seq = ++quoteLoadSeq.current; const latestLoad = () => currentJob() && seq === quoteLoadSeq.current;
      const readEpoch = acceptanceEpoch.current;
      try {
        // QJ-04: the four reads start together and are applied in the same order as before, so the editor is ready
        // after the slowest read rather than after all four in turn. Delivery and acceptance are used only when a
        // revision is saved; an unused read's failure is ignored, as before.
        const { quoteRead, activationRead, deliveryRead, acceptanceRead } = startQuoteReads(jobId);
        const response = await quoteRead;
        if (!response.ok) throw new Error("Quote read failed");
        const parsed = quoteWorkspaceResponseV1.parse(await response.json());if(!latestLoad())return;
        const activationResponse=await activationRead;if(!latestLoad())return;if(activationResponse.ok){const activationView=practiceActivationResponseV1.parse(await activationResponse.json());if(!latestLoad())return;setActivation(activationView.activation);setActivationTerms(activationView.terms);setLegacyPricing(activationView.savedV1Sample||activationView.activation?.policyVersion==="reference_fee_policy_v1");if(activationView.activation)setActivationScenario(activationView.activation.scenario);}
        const current = parsed.revisions.at(-1);setJobTreatment(parsed.taxTreatment);setRoomLayout(parsed.roomLayout);applySaved(current?.sections,Boolean(current));
        setHistory(parsed.revisions.map((item) => ({ revision: item.revision, netPence: item.netPence })));
        setRevision(parsed.draft?.revision ?? 0);if(parsed.draft)setDraftId(parsed.draft.id);
        if (current) {
          // V2-C6: a line added since the saved revision is confirmed scope without a quote line; show it to price.
          setLines(stampTreatment(v2AddLine?withAddedScope(current.lines,parsed.scope):current.lines,parsed.taxTreatment));setLinesLoaded(true);/* Outside review X3 (V11 P1-2): the job's VAT mode stamped on the saved lines is not an unsaved change, so after a changed VAT answer Preview still reopens the copy the customer holds; a new preview is refused by the server until the quote is saved again. */const savedShown=stampTreatment(current.lines,parsed.taxTreatment);savedForm.current=JSON.stringify({lines:savedShown,recipient,blocking});savedDraft.current=JSON.stringify({lines:savedShown,blocking});
          const deliveryResponse=await deliveryRead;
          if(!latestLoad())return;if(!deliveryResponse.ok)throw new Error("Delivery read failed");if(deliveryResponse.ok){const deliveryView=await deliveryResponse.json();if(!latestLoad())return;if(deliveryView){setDelivery(deliveryView.status);setSavedDocument(deliveryView);}}const acceptanceResponse=await acceptanceRead;if(acceptanceResponse.ok){const view=await acceptanceResponse.json();if(!latestLoad()||readEpoch!==acceptanceEpoch.current)return;setAcceptanceView(view);setAcceptance(view.activeAcceptance);setAcceptanceEvents(view.events.map((event:any)=>event.kind==="acceptance_cancelled"?`Acceptance cancelled for document v${event.documentVersion}`:event.kind==="declined"?`Declined document v${event.documentVersion}`:event.kind==="superseded"?`Superseded document v${event.documentVersion}`:`Accepted document v${event.documentVersion} by ${event.actor==="Customer (authenticated)"?"authenticated customer":"builder attestation"}`));}
        } else {
          setLines((all) => {
            const refreshed = all.map((line) => ({
              ...line,
              scopeRevisionId: parsed.scope.find((item) => item.scopeItemId === line.scopeItemId)?.scopeRevisionId ?? line.scopeRevisionId,
            }));
            // V2-C6: an added line also shows before the first draft revision is saved.
            return v2AddLine ? withAddedScope(refreshed, parsed.scope) : refreshed;
          });
          setLinesLoaded(true);
        }
      } catch {
        if(!latestLoad())return;setNotice("Quote data could not be loaded. Nothing was changed.");
      } finally { if(latestLoad())setQuoteReady(true); }
    }
    void loadQuote();
  }, [jobId]);
const [practiceLink,setPracticeLink]=useState("");
const [linkBusy,setLinkBusy]=useState(false);
const linkBusyRef=useRef(false);
const recipientEdited=useRef(false);const recipientRef=useRef<HTMLInputElement>(null);
const [hasSavedCustomerEmail,setHasSavedCustomerEmail]=useState(false);
// Refresh only acceptance facts on return. Never reload the editable quote workspace.
useEffect(()=>{
 let active=true;
 const refresh=async()=>{
  if(acceptanceWritesHeld())return;
  const readEpoch=acceptanceEpoch.current;
  try {
   const response=await fetch(`/api/jobs/${jobId}/quotes/acceptance`,{cache:"no-store"});
   if(!response.ok||!active)return;
   const view=await response.json();if(!currentJob()||readEpoch!==acceptanceEpoch.current)return;
   if(!active||acceptanceWritesHeld())return;
   setAcceptanceView(view);setAcceptance(view.activeAcceptance);void refreshDocumentReferences();
   setAcceptanceEvents(view.events.map((event:any)=>event.kind==="acceptance_cancelled"?`Acceptance cancelled for document v${event.documentVersion}`:event.kind==="declined"?`Declined document v${event.documentVersion}`:event.kind==="superseded"?`Superseded document v${event.documentVersion}`:`Accepted document v${event.documentVersion} by ${event.actor==="Customer (authenticated)"?"authenticated customer":"builder attestation"}`));
  }catch{ /* A later focus can retry this read without changing draft edits. */ }
 };
 const visible=()=>{if(document.visibilityState==="visible")void refresh();};
 window.addEventListener("focus",refresh);if(typeof document!=="undefined")document.addEventListener("visibilitychange",visible);
 return()=>{active=false;window.removeEventListener("focus",refresh);if(typeof document!=="undefined")document.removeEventListener("visibilitychange",visible);};
},[jobId]);
// Keep references tied to saved artifact identity, never to the draft revision.
const [savedDocument,setSavedDocument]=useState<{documentId:string;reference?:string;documentVersion:number;acceptedDocumentReferences?:Record<string,{reference:string;documentVersion:number}>}|null>(null);
const jobGeneration=useRef({jobId, token:{}});
if(jobGeneration.current.jobId!==jobId){
 jobGeneration.current={jobId,token:{}};
 customerEdited.current=false;recipientEdited.current=false; savingRef.current=false;previewingRef.current=false;linkBusyRef.current=false;
 setPartiesReady(false);setBindingId(null);setHasSavedCustomerEmail(false);setSaving(false);setPreviewing(false);setQuoteReady(false);
 setDraftId(crypto.randomUUID());setRevision(0);setNotice("");setHistory([]);setBlocking(questions);
 setLines(initialLines(source));
 setRecipient("practice-customer@example.invalid");setPreview(null);setSavedDocument(null);setDelivery("not_issued");
 setStaleApproval(false);setAcceptance(null);setAcceptanceView(null);setCustomer("Synthetic Customer");setMethod("email");
 const today=new Date();setAcceptedDate(`${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,"0")}-${String(today.getDate()).padStart(2,"0")}`);
 setAcceptanceEvents([]);setActivation(null);setLegacyPricing(false);setActivationTerms(null);setActivationScenario("no_charge");setPracticeLink("");setLinkBusy(false);
}
const generation=jobGeneration.current.token;
const currentJob=()=>jobGeneration.current.token===generation;
// A switch live from another card (the V2 Plan) refreshes this job's activation without touching quote edits.
useEffect(()=>{
 const changed=(event:Event)=>{if((event as CustomEvent).detail!==jobId)return;void(async()=>{
  const response=await fetch(`/api/jobs/${jobId}/quotes/activation`,{cache:"no-store"});if(!currentJob()||!response.ok)return;
  const view=practiceActivationResponseV1.parse(await response.json());if(!currentJob())return;
  setActivation(view.activation);setActivationTerms(view.terms);setLegacyPricing(view.savedV1Sample||view.activation?.policyVersion==="reference_fee_policy_v1");if(view.activation)setActivationScenario(view.activation.scenario);
 })().catch(()=>{});};
 window.addEventListener("job-lifecycle-changed",changed);return()=>window.removeEventListener("job-lifecycle-changed",changed);
},[jobId]);
async function refreshDocumentReferences(){
 try{
  const response=await fetch(`/api/jobs/${jobId}/quotes/delivery`,{cache:"no-store"});
  if(!response.ok||!currentJob())return;
  const saved=await response.json();if(!currentJob())return;
  setSavedDocument(saved);return saved;
 }catch{ /* A failed read cannot invent an artifact reference. */ }
}
// Preserve a preview of this saved artifact: removing it after Continue focuses
// Start would shrink quote history and move the focused control off-screen.
useEffect(()=>{
 if(sectionNavigationKey!=="#quote")return;
 let active=true;const navigatedPreview=preview;
 void refreshDocumentReferences().then(saved=>{
  if(!active||!currentJob()||!saved)return;
  setPreview(current=>current===navigatedPreview&&current&&(current.documentId!==saved.documentId||current.version!==saved.documentVersion)?null:current);
 });
 return()=>{active=false;};
},[jobId,sectionNavigationKey]);
// H1 CL-05 (Q99 round 2): on the local V2 stack the builder can withdraw every live customer link on this job, also after
// a reload. One request per press and no retry, so a late repeat can't withdraw a link issued after it.
async function withdrawCustomerLinks(){
 if(linkBusyRef.current||savingRef.current||previewingRef.current)return;
 linkBusyRef.current=true;setLinkBusy(true);
 try{
  const response=await fetch(`/api/jobs/${jobId}/shadow-demo/customer-link`,{method:"DELETE",cache:"no-store"});if(!currentJob())return;
  const result=response.ok?await response.json().catch(()=>null) as {version?:string;revoked?:unknown}|null:null;if(!currentJob())return;
  if(result?.version!=="shadow-guide-customer-links-revoked.v1"||typeof result.revoked!=="number")throw new Error();
  setPracticeLink("");
  setNotice(result.revoked===0?"No customer link was live. Nothing to withdraw.":"Customer link withdrawn. The link and any customer signed in with it stop working now.");
 }catch{if(!currentJob())return;setNotice("The customer link could not be withdrawn. Try again.");}
 finally{if(currentJob()){linkBusyRef.current=false;setLinkBusy(false);}}
}
async function getPracticeCustomerLink(){
 if(linkBusyRef.current||savingRef.current||previewingRef.current)return;
 setPracticeLink("");
 if(!preview||preview.signature!==signature||preview.bindingId!==bindingId){setNotice("The quote changed. Preview and approve it again.");return;}
 if(["retryable","outcome_unknown"].includes(delivery)){setNotice("Check the uncertain delivery before requesting a customer link.");return;}
 linkBusyRef.current=true;setLinkBusy(true);
 try {
  const post=async(path:string,input:unknown)=>{
   const response=await fetch(`/api/jobs/${jobId}/${path}`,{method:"POST",headers:{"content-type":"application/json"},cache:"no-store",body:JSON.stringify(input)});
   if(!response.ok)throw new Error();
   return response.json();
  };
  if(delivery!=="simulated_delivery"){
   const sent=await post("quotes/delivery",{version:"quote-send-command.v1",commandId:crypto.randomUUID(),documentId:preview.documentId,contentHash:preview.hash,recipient});if(!currentJob())return;
   if(sent.documentId!==preview.documentId||sent.contentHash!==preview.hash||!["queued","simulated_delivery"].includes(sent.status))throw new Error();
   setDelivery(sent.status);
   if(sent.status!=="simulated_delivery"){
    const executed=await post("quotes/delivery/execute",{version:"quote-execute-command.v1",documentId:preview.documentId,mode:"success"});if(!currentJob())return;
    setDelivery(executed.status);
    if(executed.documentId!==preview.documentId||executed.contentHash!==preview.hash||executed.status!=="simulated_delivery")throw new Error();
   }
  }
  const parties=await fetch(`/api/jobs/${jobId}/parties`,{cache:"no-store"});
  if(!parties.ok)throw new Error();
  const party=await parties.json();if(!currentJob())return;
  if(party.currentIds?.bindingId!==preview.bindingId)throw new Error();
  const issued=await post("shadow-demo/customer-link",{version:"shadow-guide-customer-link.v1",customerId:party.currentIds.customerId,documentId:preview.documentId});if(!currentJob())return;
  if(issued.version!=="shadow-guide-customer-link-issued.v1"||issued.delivery!=="simulated_delivery"||issued.realExternalActions!==0||typeof issued.path!=="string"||!issued.path.startsWith("/customer/sign-in#"))throw new Error();
  setPracticeLink(new URL(issued.path,window.location.origin).href);
  setNotice("Practice link ready. Nothing emailed or texted. Open it in a separate customer browser.");
 }catch{if(!currentJob())return;setDelivery("outcome_unknown");setNotice("The practice link could not be confirmed. Check the saved quote and delivery before trying again.");}
 finally{if(currentJob()){linkBusyRef.current=false;setLinkBusy(false);}}
}
async function save(){
 if(savingRef.current||!quoteReady)return;
 savingRef.current=true;setSaving(true);setNotice("");
 try{
  const response=await fetch(`/api/jobs/${jobId}/quotes`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({contractVersion:"quote_draft_command_v1",draftId,expectedRevision:revision,currency:"GBP",taxPolicyVersion:M1_QUOTE_POLICY.taxPolicyVersion,blockingQuestions:blocking,lines,...(sections?{sections}:{})})});
  if(!currentJob())return;
  if(response.status===409){setNotice("This quote changed. Review the latest version.");return;}
  if(!response.ok){setNotice("This draft could not be saved. Your entered prices are still here.");return;}
  const parsed=quoteWorkspaceResponseV1.parse(await response.json());if(!currentJob())return;const current=parsed.revisions.at(-1)!;
  setJobTreatment(parsed.taxTreatment);setRevision(current.revision);setRewording([]);setHistory(parsed.revisions.map(x=>({revision:x.revision,netPence:x.netPence})));setLines(form=>v2AddLine?afterSaveLines(current.lines,parsed.scope,form):current.lines);applySaved(current.sections);savedForm.current=JSON.stringify({lines:current.lines,recipient,blocking});savedDraft.current=JSON.stringify({lines:current.lines,blocking});
  const badRecipient=recipientProblem(recipient);
  setNotice(badRecipient?`Draft revision ${current.revision} saved, but not the recipient: ${badRecipient}`:`Draft revision ${current.revision} saved. Rate confirmations are recorded once; nothing was sent or billed.`);
 }catch{if(!currentJob())return;setNotice("The save result could not be confirmed. Your prices are still here; reload the saved revision before issuing.");}
 finally{if(currentJob()){savingRef.current=false;setSaving(false);}}
}
const signature=JSON.stringify({lines,recipient,total:result.totals.total.pence,...(sections?{sections}:{})});useEffect(()=>{setPracticeLink("");},[signature,bindingId,jobId]);// Standalone demonstration formatter only; server-created artifacts supply their own references.
function makeDocument(version:number){return{schemaVersion:"quote-document.v1" as const,documentVersion:version,reference:`Q-${String(version).padStart(4,"0")}`,quoteRevisionId:lines[0]!.scopeRevisionId,currency:"GBP" as const,issuer:{name:"A Builder Ltd",address:["1 Trade Road","London"],email:"builder@example.test"},customer:{name:"Synthetic Customer",address:["14 King Street","London"],email:recipient},lines:lines.filter(x=>x.included&&x.quantity&&x.unit&&x.unitRatePence!==null).map(x=>({scopeItemId:x.scopeItemId,description:x.description,quantity:x.quantity!,unit:x.unit!,netPence:x.unitRatePence!})),exclusions:lines.filter(x=>!x.included).map(x=>`${x.description}: ${x.exclusionReason}`),qualifications:["Synthetic fixture only; subject to clear site access"],subtotalPence:result.totals.subtotal.pence,discountPence:result.totals.discount.pence,netPence:result.totals.net.pence,taxPence:result.totals.tax.pence,totalPence:result.totals.total.pence};}async function createPreview(){
 if(savingRef.current||previewingRef.current)return;
 {const badRecipient=recipientProblem(recipient);if(badRecipient){setNotice(badRecipient);recipientRef.current?.focus();return;}}
 previewingRef.current=true;setPreviewing(true);setNotice("");
 try{
  const response=await fetch(`/api/jobs/${jobId}/quotes/preview`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"quote-preview-command.v1",recipient,expectedRevision:revision})});
  if(!currentJob())return;if(!response.ok){const refused=await response.json().catch(()=>null) as {code?:string}|null;if(!currentJob())return;if(refused?.code==="QUOTE_VAT_REGISTRATION_NEEDED"){setVatQuestion(true);setNotice("Tell us whether you're VAT-registered, then save and preview the quote.");return;}setNotice(refused?.code==="QUOTE_VAT_MODE_CHANGED"?"Your VAT registration changed since this quote was saved. Save the quote again so its VAT is right, then preview it.":"The quote changed. Preview and approve it again.");return;}
  const data=await response.json();if(!currentJob())return;
  setSavedDocument(previous=>({...data.view,acceptedDocumentReferences:previous?.acceptedDocumentReferences,reference:data.document?.documentVersion===data.view.documentVersion?data.document?.reference:undefined,documentVersion:data.document?.documentVersion??data.view.documentVersion}));
  savedForm.current=JSON.stringify({lines,recipient,blocking});
  setPreviewRooms(data.document?.sections?data.document:null);setPreview({frozenLines:Array.isArray(data.document?.lines)?data.document.lines.length:null,frozenTotalPence:typeof data.document?.totalPence==="number"?data.document.totalPence:null,version:data.document?.documentVersion??data.view.documentVersion,reference:data.document?.documentVersion===data.view.documentVersion?data.document?.reference:undefined,signature,documentId:data.view.documentId,hash:data.view.contentHash,bindingId:data.document?.jobParties?.bindingId??null,partyName:data.document?.customer?.name??"",issuerName:data.document?.issuer?.name??"A Builder Ltd"});
  setDelivery(data.view.status);setNotice(`Showing quote version ${data.view.documentVersion} for ${recipient}.`);
 }catch{if(!currentJob())return;setNotice("The quote preview could not be confirmed. Check the saved quote and preview it again before sending.");}
 finally{if(currentJob()){previewingRef.current=false;setPreviewing(false);}}
}
// CW-26 straight-through quote: after "Looks right, show me the quote" on the check screen, this editor runs its own
// Save draft revision, then its own Preview this quote, in that order, and stops with plain words at the first step
// that can't go on. Nothing is sent: Send stays the builder's own press.
const straight=useRef<{jobId:string;recipient:string|null;saved:boolean;previewed:boolean}|null|undefined>(undefined);const[straightNote,setStraightNote]=useState("");
// Which job's customer and site read has finished, so the run never acts on a read still in flight.
const[partiesCheckedFor,setPartiesCheckedFor]=useState<string|null>(null);const partiesChecked=partiesCheckedFor===jobId;
useEffect(()=>{if(!designed||readOnly){straight.current=null;return;}if(straight.current!==undefined)return;const handOff=takeStraight(jobId);straight.current=handOff?{...handOff,jobId,saved:false,previewed:false}:null;if(handOff?.recipient&&!recipientEdited.current){recipientEdited.current=true;setRecipient(handOff.recipient);}},[designed,readOnly,jobId]);
async function download(){if(!preview||preview.signature!==signature){setNotice("The quote changed. Preview and approve it again.");return;}if(preview.bindingId!==bindingId){setNotice(PARTIES_CHANGED);return;}location.assign(`/api/jobs/${jobId}/quotes/artifacts/${preview.documentId}`);}async function send(){if(previewingRef.current||savingRef.current)return;if(!preview||preview.signature!==signature){setStaleApproval(true);setNotice("The quote changed. Preview and approve it again.");return;}if(preview.bindingId!==bindingId){setStaleApproval(true);setNotice(PARTIES_CHANGED);return;}setStaleApproval(false);try{const response=await fetch(`/api/jobs/${jobId}/quotes/delivery`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"quote-send-command.v1",commandId:crypto.randomUUID(),documentId:preview.documentId,contentHash:preview.hash,recipient})});if(!currentJob())return;if(!response.ok){setNotice("The quote changed. Preview and approve it again.");return;}const data=await response.json();if(!currentJob())return;setDelivery(data.status);setNotice(deliveryNotice(data.status));}catch{if(!currentJob())return;setDelivery("outcome_unknown");setNotice(deliveryNotice("outcome_unknown"));}}async function advance(mode:"success"|"timeout"|"reconcile"){const response=await fetch(`/api/jobs/${jobId}/quotes/delivery/execute`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"quote-execute-command.v1",documentId:preview?.documentId,mode})});if(!currentJob())return;if(response.ok){const data=await response.json();if(!currentJob())return;setDelivery(data.status);setNotice(deliveryNotice(data.status));}}async function recordAcceptance() {
 if(!currentJob()||acceptanceReadOnly.current||acceptanceWritesHeld())return;
 if(delivery!=="simulated_delivery"||!preview||preview.signature!==signature){setNotice("Stale acceptance blocked: issue the exact current document first.");return;}
 let command:PendingAcceptance["command"];
 try {
  command={version:"quote-acceptance-command.v1",commandId:crypto.randomUUID(),documentId:preview.documentId,documentHash:preview.hash,documentVersion:preview.version,statedCustomerName:customer,statedMethod:method,acceptedAt:new Date(Math.min(new Date(`${acceptedDate}T12:00:00`).getTime(),Date.now())).toISOString()};
 } catch {setNotice("Enter a valid customer approval date before recording acceptance.");return;}
 const pending={command,body:JSON.stringify(command)};
 pendingAcceptance.current=pending;
 await postAcceptance(pending,false);
}
async function postAcceptance(pending:PendingAcceptance,retry:boolean) {
 const owner=acceptanceOwner.current;
 if(!currentJob()||acceptanceReadOnly.current||owner.jobId!==jobId||pendingAcceptance.current!==pending)return;
 if(acceptancePhaseRef.current==="posting"||acceptancePhaseRef.current==="reading")return;
 const requestEpoch=++acceptanceEpoch.current;
 setAcceptancePhaseBoth("posting");setAcceptanceRecoveryNotice("");setNotice("");
 let view:QuoteAcceptanceRead;
 try {
  const response=await fetch(`/api/jobs/${jobId}/quotes/acceptance`,{method:"POST",headers:{"content-type":"application/json"},body:pending.body});
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  const raw:unknown=await response.json();
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  if(!response.ok){
   // These initial input/document refusals precede the command boundary. A retry
   // cannot use them to erase an earlier unknown outcome; other legacy errors
   // (including DATABASE_UNAVAILABLE/400) also remain uncertain.
   const code=(raw as {code?:string}|null)?.code;
   if(!retry&&((response.status===400&&code==="INVALID_QUOTE")||(response.status===409&&code==="STALE_ACCEPTANCE"))){
    releaseAcceptanceHold();setNotice(code==="INVALID_QUOTE"?"Acceptance details were refused. Check the customer, method and date before trying again.":"This quote version needs its own acceptance. Load the saved quote and preview its exact terms before trying again.");return;
   }
   throw new Error("ACCEPTANCE_UNCONFIRMED");
  }
  view=quoteAcceptanceReadV1.parse(raw);
  if(view.jobId!==jobId)throw new Error("WRONG_ACCEPTANCE_JOB");
 } catch {
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  setAcceptancePhaseBoth("unknown");
  setAcceptanceRecoveryNotice("The acceptance result is unknown: it may or may not have been saved. Load the saved acceptance to check before doing anything else. You can also retry this same request; no new acceptance is sent automatically.");
  return;
 }
 if(!acceptanceRequestCurrent(owner,requestEpoch))return;
 applyAcceptanceView(view);releaseAcceptanceHold();
 setNotice(confirmsAcceptance(view,pending)?"Job accepted. No plan was activated and no fee, journal or charge was created.":"The acceptance request was confirmed. The saved quote status has changed; check its history before continuing.");
 await refreshAfterAcceptance(owner);
}
async function loadSavedAcceptance() {
 const pending=pendingAcceptance.current,owner=acceptanceOwner.current;
 if(!pending||!currentJob()||acceptancePhaseRef.current!=="unknown")return;
 const requestEpoch=++acceptanceEpoch.current;
 setAcceptancePhaseBoth("reading");
 try {
  const response=await fetch(`/api/jobs/${jobId}/quotes/acceptance`,{cache:"no-store"});
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  if(!response.ok)throw new Error("ACCEPTANCE_READ_UNAVAILABLE");
  const view=quoteAcceptanceReadV1.parse(await response.json());
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  if(view.jobId!==jobId)throw new Error("WRONG_ACCEPTANCE_JOB");
  applyAcceptanceView(view);
  if(!confirmsAcceptance(view,pending)){
   setAcceptancePhaseBoth("unknown");
   setAcceptanceRecoveryNotice("The saved facts do not yet confirm this acceptance request. Load the saved acceptance again or retry this same request. Other quote actions remain on hold.");return;
  }
  releaseAcceptanceHold();setNotice("Saved acceptance loaded for this exact quote. Check the accepted terms below; no new acceptance was sent.");
 } catch {
  if(!acceptanceRequestCurrent(owner,requestEpoch))return;
  setAcceptancePhaseBoth("unknown");
  setAcceptanceRecoveryNotice("The saved acceptance could not be checked. The request result is still unknown. Load it again or retry this same request; other quote actions remain on hold.");return;
 }
 await refreshAfterAcceptance(owner);
}
function applyAcceptanceView(view:QuoteAcceptanceRead) {
 setAcceptanceView(view);setAcceptance(view.activeAcceptance);void refreshDocumentReferences();
 setAcceptanceEvents(view.events.map(event=>event.kind==="acceptance_cancelled"?`Acceptance cancelled for document v${event.documentVersion}`:event.kind==="declined"?`Declined document v${event.documentVersion}`:event.kind==="superseded"?`Superseded document v${event.documentVersion}`:`Accepted document v${event.documentVersion} by ${event.actor==="Customer (authenticated)"?"authenticated customer":"builder attestation"}`));
}
async function refreshAfterAcceptance(owner:{jobId:string}) {
 if(!currentJob()||acceptanceOwner.current!==owner)return;
 try {await onCommitted?.();}
 catch {if(currentJob()&&acceptanceOwner.current===owner)setNotice("Acceptance was confirmed. Some job details could not refresh; reload this page to check them.");}
}
async function switchLive(){if(acceptanceWritesHeld())return;if(!acceptance){setNotice("Exact accepted terms are required before switch live.");return;}const response=await fetch(`/api/jobs/${jobId}/quotes/activation`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"practice-activation-command.v1",commandId:crypto.randomUUID(),scenario:activationScenario})});if(!currentJob())return;if(!response.ok){setNotice("This practice job could not start. Check that the exact accepted quote is still current.");return;}const view=practiceActivationResponseV1.parse(await response.json());if(!currentJob())return;setActivation(view.activation);setActivationTerms(view.terms);setLegacyPricing(view.savedV1Sample||view.activation?.policyVersion==="reference_fee_policy_v1");window.dispatchEvent(new CustomEvent("job-lifecycle-changed",{detail:jobId}));localStorage.setItem("jobguard:m1-15-lineage",JSON.stringify({jobId,scopeItemIds:lines.filter(x=>x.included).map(x=>x.scopeItemId),acceptedDocumentVersion:view.activation?.acceptedDocumentVersion??acceptance.documentVersion}));setNotice(view.savedV1Sample||view.activation?.policyVersion==="reference_fee_policy_v1"?"Practice job started. The agreed quote and its price limit are saved. Nothing was sent or charged.":"Practice job started. The agreed quote and its terms are saved. Nothing was sent or charged.");await onCommitted?.();}async function disposition(kind:"declined"|"superseded"|"acceptance_cancelled"){if(acceptanceWritesHeld())return;const target=acceptance?{documentId:acceptance.documentId,documentHash:acceptance.documentHash,documentVersion:acceptance.documentVersion}:preview?{documentId:preview.documentId,documentHash:preview.hash,documentVersion:preview.version}:null;if(!target)return;const response=await fetch(`/api/jobs/${jobId}/quotes/acceptance/disposition`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({version:"quote-disposition-command.v1",commandId:crypto.randomUUID(),...target,kind,occurredAt:new Date().toISOString()})});if(!currentJob())return;if(!response.ok){setNotice("The quote changed. Reload and try again.");return;}const view=await response.json();if(!currentJob())return;setAcceptanceView(view);setAcceptance(view.activeAcceptance);void refreshDocumentReferences();setAcceptanceEvents(view.events.map((event:any)=>event.kind==="acceptance_cancelled"?`Acceptance cancelled for document v${event.documentVersion}`:event.kind==="declined"?`Declined document v${event.documentVersion}`:event.kind==="superseded"?`Superseded document v${event.documentVersion}`:`Accepted document v${event.documentVersion} by ${event.actor==="Customer (authenticated)"?"authenticated customer":"builder attestation"}`));setNotice(kind==="acceptance_cancelled"?"Pre-live acceptance cancelled. The acceptance and quote remain in history.":kind==="declined"?"Quote declined and audit history preserved.":"Quote superseded; original document retained.");await onCommitted?.();}function decline(){return disposition("declined")}function cancelAcceptance(){return disposition("acceptance_cancelled")}
const acceptedReference=acceptance?.documentId?savedDocument?.acceptedDocumentReferences?.[acceptance.documentId]:undefined;
const verifiedAcceptedReference=acceptedReference?.documentVersion===acceptance?.documentVersion?acceptedReference?.reference:undefined;
const shownDocument=preview?{reference:preview.reference,documentVersion:preview.version}:savedDocument;
const separateWork=beforeProof!==undefined||beforeInvoices!==undefined;
const activationSummary=acceptance&&live&&<><h2>Job started · agreed quote saved</h2><CustomerPaymentStatus jobId={jobId}/><dl><div><dt>Accepted net</dt><dd data-testid="accepted-net">{pounds(activation.acceptedNetPence)}</dd></div></dl>{legacyPricing?<details open><summary>Earlier proposed pricing (v1)</summary><h3>Earlier proposed pricing (v1)</h3><dl><div><dt>Recovery cap</dt><dd data-testid="recovery-cap">{pounds(activation.recoveryCapPence)}</dd></div><div><dt>Base status</dt><dd data-testid="base-status">{activation.baseStatus}</dd></div><div><dt>Base credit</dt><dd data-testid="base-credit">{pounds(activation.baseCreditPence)}</dd></div></dl><strong>{activation.scenario==="no_charge"?"No charge":"Simulated fee scenario — no payment"}</strong><p>Practice only — no real job or payment activated</p><p>This pilot activation creates no {BRAND_NAME} fee, obligation, journal, or collection request.</p><p>Accepted document v{activation.acceptedDocumentVersion} and accepted net value are frozen. Later variations cannot enlarge the cap.</p><p className="illustrative">Illustrative only until D01 approval: £79.00 principal and a 1.5% accepted-net-value recovery cap. No real charge or collection.</p></details>:<><p data-testid="activation-policy">{activationTerms?.policyVersion}</p><p>{activationTerms?.smallJob?"Small job":"Standard job"} · recorded once when this job started</p><p>Practice only — no real job or payment activated</p><p>This practice activation creates no {BRAND_NAME} fee, obligation, journal, or collection request.</p><p>Accepted document v{activation.acceptedDocumentVersion} and accepted net value are frozen.</p><dl><dt>Practice charges</dt><dd data-testid="base-credit">{pounds(activation.baseCreditPence)}</dd></dl></>}<button className={buttonClass} onClick={back}>Next: review this job</button></>;
// V2-SQ-I-2/3 (copied from #918): designed, site work, proof, extras and the final account sit outside the legacy wrapper.
const activationPanel=acceptance&&live&&<section className={designed?"designed-activation":"activation-card"} aria-label="Live activation">{designed?<div className="card card-body">{activationSummary}</div>:activationSummary}{designed?<>{beforeProof}{proofStage}<JobVariations designed jobId={jobId} legacyPricing={legacyPricing} hidden={hidden}/>{finalAccount}</>:<>{beforeProof}{proofStage}<JobVariations jobId={jobId} legacyPricing={legacyPricing}/>{finalAccount}</>}</section>;
const savedForm=useRef(JSON.stringify({lines,recipient,blocking}));
// #1132: the server previews the saved revision, so any unsaved price, quantity or row change blocks Preview until saved.
const savedDraft=useRef<string|null>(null);const draftUnsaved=savedDraft.current!==null&&JSON.stringify({lines,blocking})!==savedDraft.current;/* No loaded revision: the preview carries expectedRevision 0, which the server always refuses. */
const quoteHistoryRef=useRef<HTMLDetailsElement|null>(null);
const historyManuallyOpened=useRef<boolean|null>(null);
const historyJob=useRef(jobId);
if(historyJob.current!==jobId){historyJob.current=jobId;historyManuallyOpened.current=null;if(quoteHistoryRef.current)quoteHistoryRef.current.open=true;}
// Append these hooks after the existing quote state: acceptance recovery owns only
// its command, lifetime and read epoch, and never reloads editable draft fields.
type AcceptancePhase="idle"|"posting"|"unknown"|"reading";
const [acceptancePhase,setAcceptancePhase]=useState<AcceptancePhase>("idle"),[acceptanceRecoveryNotice,setAcceptanceRecoveryNotice]=useState("");
const acceptancePhaseRef=useRef<AcceptancePhase>("idle"),pendingAcceptance=useRef<PendingAcceptance|null>(null),acceptanceEpoch=useRef(0),acceptanceOwner=useRef({jobId});
if(acceptanceOwner.current.jobId!==jobId){
 acceptanceOwner.current={jobId};pendingAcceptance.current=null;acceptanceEpoch.current++;acceptancePhaseRef.current="idle";
 setAcceptancePhase("idle");setAcceptanceRecoveryNotice("");
}
useEffect(()=>{
 const owner=acceptanceOwner.current;
 return()=>{if(acceptanceOwner.current===owner){acceptanceOwner.current={jobId};acceptanceEpoch.current++;pendingAcceptance.current=null;acceptancePhaseRef.current="idle";}};
},[jobId]);
function acceptanceWritesHeld(){return pendingAcceptance.current!==null||acceptancePhaseRef.current!=="idle";}
function acceptanceRequestCurrent(owner:{jobId:string},requestEpoch:number){return currentJob()&&acceptanceOwner.current===owner&&acceptanceEpoch.current===requestEpoch;}
function setAcceptancePhaseBoth(phase:AcceptancePhase){acceptancePhaseRef.current=phase;setAcceptancePhase(phase);}
function releaseAcceptanceHold(){pendingAcceptance.current=null;acceptanceEpoch.current++;setAcceptancePhaseBoth("idle");setAcceptanceRecoveryNotice("");}
const acceptanceReadOnly=useRef(readOnly);acceptanceReadOnly.current=readOnly;
const acceptanceRecoveryRef=useRef<HTMLElement|null>(null);
useEffect(()=>{if(acceptancePhase==="unknown")acceptanceRecoveryRef.current?.focus();},[acceptancePhase]);
// QE-01: true only after the latest load read the saved quote successfully; the add box replays saved adds only then.
// Declared after the other hooks so their order is unchanged.
const[linesLoaded,setLinesLoaded]=useState(false);const quoteLoadSeq=useRef(0);
const acceptanceHeld=acceptancePhase!=="idle";
const acceptanceRecovery=acceptanceHeld&&<section ref={acceptanceRecoveryRef} tabIndex={-1} aria-label="Acceptance recovery" role="status">
 <h2>{acceptancePhase==="posting"?"Recording acceptance…":acceptancePhase==="reading"?"Checking saved acceptance…":"Check the saved acceptance"}</h2>
 {acceptanceRecoveryNotice&&<p>{acceptanceRecoveryNotice}</p>}
 {readOnly&&<p>This quote is now read-only. Load the saved acceptance to check its history.</p>}
 {acceptancePhase!=="posting"&&<>
  <button type="button" disabled={acceptancePhase!=="unknown"} onClick={()=>void loadSavedAcceptance()}>Load the saved acceptance</button>
  <button type="button" disabled={readOnly||acceptancePhase!=="unknown"} onClick={()=>{const pending=pendingAcceptance.current;if(pending)void postAcceptance(pending,true);}}>Retry this same acceptance</button>
 </>}
</section>;

const startControl=!live&&<>{legacyPricing&&<><label>Practice activation scenario<select aria-label="Practice activation scenario" value={activationScenario} onChange={e=>setActivationScenario(e.target.value as "no_charge"|"simulated_base_obligation")}><option value="no_charge">No-charge practice job</option><option value="simulated_base_obligation">Separate simulated £79 obligation (unpaid)</option></select></label><p>The simulated-fee option is an isolated reference scenario, not a payment.</p></>}<button id="practice-start-job" className={primaryClass} disabled={readOnly||!partiesReady||!quoteReady||saving||previewing||acceptanceHeld} onClick={()=>void switchLive()}>Start this practice job</button></>;
const lineCard=(line:QuoteLine)=><article className="quote-line" key={line.id}><div className="quote-line-head"><strong>{line.description}</strong><label className={designed?"checkrow":undefined}><input type="checkbox" checked={line.included} onChange={e=>update(line.id,{included:e.target.checked,exclusionReason:e.target.checked?null:(line.exclusionReason||"Customer excluded")})}/> Include</label></div><div className="price-grid"><label>Quantity<input aria-label={`Quantity ${line.description}`} value={line.quantity??""} onChange={e=>update(line.id,{quantity:e.target.value||null})}/></label><label>Unit<input aria-label={`Unit ${line.description}`} value={line.unit??""} onChange={e=>update(line.id,{unit:e.target.value||null})}/></label><label>Unit rate (£)<input aria-label={`Unit rate ${line.description}`} inputMode="decimal" value={line.unitRatePence===null?"":`${Math.floor(line.unitRatePence/100)}.${String(line.unitRatePence%100).padStart(2,"0")}`} onChange={e=>update(line.id,{unitRatePence:poundsToPence(e.target.value),rateProvenance:poundsToPence(e.target.value)===null?null:"entered"})}/></label><label>Discount %<input aria-label={`Discount ${line.description}`} value={line.discountPercent} onChange={e=>update(line.id,{discountPercent:e.target.value})}/></label></div>{!line.included&&<label>Exclusion reason<input aria-label={`Exclusion reason ${line.description}`} value={line.exclusionReason??""} onChange={e=>update(line.id,{exclusionReason:e.target.value||null})}/></label>}<small>{line.origin==="human"?"Added by you":"From your description"} · Price: {line.rateProvenance==="price_book"?<span data-testid="from-price-book">from your price book{bookNames[line.id]?`: ${bookNames[line.id]}`:""}</span>:line.rateProvenance==="entered"?"entered by you":"not confirmed yet"}</small></article>;
// CW-26: the straight-through run (see above). Last of the editor's hooks, after every value it reads is declared.
useEffect(()=>{const run=straight.current;if(run&&run.jobId!==jobId){straight.current=null;return;}if(!run||!quoteReady||!partiesChecked||saving||previewing)return;
 const stop=(why:string)=>{straight.current=null;setStraightNote(`We stopped before the preview: ${why} Everything you typed is kept.`);};
 if(preview&&preview.signature===signature){straight.current=null;setStraightNote("");setTimeout(()=>document.querySelector('section[aria-label="Quote preview"]')?.querySelector("button.btn.primary, [data-testid=practice-send-note]")?.scrollIntoView({block:"end"}),0);return;}
 if(!partiesReady){stop("the quote needs the customer and site. Add them under Customer and site, then press Preview this quote.");return;}
 if(result.amountProblem===true){stop("a price is too large to save. Check the prices, then press Save draft revision.");return;}
 if(revision===0||draftUnsaved){if(run.saved){stop(notice||"the quote could not be saved. Press Save draft revision to try again.");return;}run.saved=true;void save();return;}
 if(!result.issuable){stop("some rows still need a price or an answer. Add them, save, then press Preview this quote.");return;}
 if(layoutUnsaved||priceWording.length>0){stop("the room layout or wording needs a look. Check it, save, then press Preview this quote.");return;}
 if(run.previewed){stop(notice||"the preview did not open. Press Preview this quote to try again.");return;}
 run.previewed=true;void createPreview();
},[jobId,quoteReady,partiesChecked,partiesReady,saving,previewing,preview,signature,result.amountProblem,result.issuable,revision,draftUnsaved,layoutUnsaved,priceWording.length,notice]);
const quoteFields=<fieldset disabled={readOnly||!quoteReady||saving||previewing||acceptanceHeld||filling} style={{border:0,padding:0,margin:0,minWidth:0}}><div className="quote-layout"><div className={designed?"card card-body form":undefined}><h2>Price the work</h2>{vatQuestion&&<QuoteVatQuestion onAnswered={treatment=>{setVatQuestion(false);setJobTreatment(treatment);setLines(all=>stampTreatment(all,treatment));setNotice("Thanks. Save the quote so its VAT is right, then preview it.");}}/>}{jobTreatment?<label className="tax-policy">Tax policy<select aria-label="Tax policy" value={jobTreatment} disabled><option value={jobTreatment}>{taxPolicyText(jobTreatment)}</option></select></label>:<><label className="tax-policy">Tax policy<select aria-label="Tax policy" value="standard_rate_20" disabled><option value="standard_rate_20">Illustrative standard VAT at 20%</option></select></label><label>Check tax treatment support<select aria-label="Check tax treatment support" value={lines[0]?.taxTreatment??"standard_rate_20"} onChange={e=>{setLines(all=>all.map(line=>({...line,taxTreatment:e.target.value})));}}><option value="standard_rate_20">Illustrative standard VAT at 20%</option><option value="unsupported">Unsupported tax treatment</option></select></label></>}{lines.some(x=>x.taxTreatment!=="standard_rate_20"&&x.taxTreatment!=="not_vat_registered")&&<p role="alert">This tax treatment is unavailable in the practice quote. Your draft prices have been retained.</p>}{roomLayout&&flatKept&&<p className="helper" data-testid="quote-flat-kept">This quote was saved without rooms, so it stays that way. <button type="button" onClick={()=>setRoomModes(Object.fromEntries(roomGroups(lines,roomOf).map(group=>[group.name,"itemised" as RoomMode])))}>Lay out by room</button></p>}{roomLayout&&sections?roomGroups(lines,roomOf).map(group=>{const mode=ownEntry(roomModes,group.name)??ownEntry(saved.modes,group.name)??"itemised";return <section className="quote-room" key={group.name} aria-label={`Price ${group.name}`} data-testid="quote-editor-room"><header className="quote-room-head"><h3>{group.name}</h3>{mode==="room_total"&&<span data-testid="quote-editor-room-total">Room total {pounds(editorRoomTotal(group.lines))}</span>}</header>{group.lines.some(line=>line.included)&&<label>Show as<select aria-label={`Show ${group.name} as`} value={mode} onChange={e=>setRoomModes(m=>({...m,[group.name]:e.target.value as RoomMode}))}><option value="itemised">Itemised</option><option value="room_total">One room total</option></select></label>}{group.lines.map(lineCard)}</section>}):lines.map(lineCard)}</div><aside className="quote-side"><section className={designedCard("totals")}><h2>Live totals</h2><p>Quote revision <strong data-testid="quote-revision">{revision}</strong></p>{history.length>1&&<><p>Price change: +{pounds(history.at(-1)!.netPence-history.at(-2)!.netPence)} before VAT</p><section aria-label="Earlier revisions"><h3>Earlier revisions</h3>{history.map(x=><p key={x.revision}>Revision {x.revision}: {pounds(x.netPence)} before VAT</p>)}</section></>}<dl><div><dt>Subtotal</dt><dd>{pounds(result.totals.subtotal.pence)}</dd></div><div><dt>Discounts</dt><dd>−{pounds(result.totals.discount.pence)}</dd></div><div><dt>Net (before VAT)</dt><dd data-testid="quote-net">{pounds(result.totals.net.pence)}</dd></div>{result.totals.taxGroups[0]?.treatment==="not_vat_registered"?<div><dt>VAT</dt><dd data-testid="quote-vat">No VAT (not VAT-registered)</dd></div>:<div><dt>VAT (20%)</dt><dd data-testid="quote-vat">{pounds(result.totals.tax.pence)}</dd></div>}<div className="grand"><dt>{result.totals.taxGroups[0]?.treatment==="not_vat_registered"?"Total":"Total (inc VAT)"}</dt><dd data-testid="quote-gross">{pounds(result.totals.total.pence)}</dd></div></dl></section><section className={designedCard("coverage")} aria-label="What’s priced"><h2>What’s priced</h2><p>Unpriced captured scope: {result.coverage.unpricedCaptured.length}</p><p>Excluded items: {result.coverage.excluded.length}</p>{result.coverage.excluded.map(x=><small key={x.scopeItemId}>{x.description}: {x.reason}</small>)}<p>Blocking questions: {result.coverage.unresolvedBlockingQuestions.length}</p>{blocking.map(q=><button className={buttonClass} key={q} onClick={()=>setBlocking(all=>all.filter(x=>x!==q))}>Resolve: {q}</button>)}<p>Extras you added: {result.coverage.humanAddedExtras.length}</p></section>{result.blockers.length>0&&<section className={designed?"quote-blockers note error":"quote-blockers"} role="alert"><h2>Cannot issue this quote</h2>{result.blockers.map((x,i)=><p key={`${x.code}-${i}`}>{x.message}</p>)}</section>}{roomLayout&&!readOnly&&<V2PriceBookFill lines={lines} disabled={saving||previewing} onBusy={setFilling} onFill={fill=>{setLines(all=>all.map(x=>{const price=fill.prices.find(p=>p.id===x.id);return price&&fillLands(x,price)?{...x,unitRatePence:price.unitRatePence,rateProvenance:"price_book"}:x}));setBookNames(names=>({...names,...Object.fromEntries(fill.prices.map(p=>[p.id,p.name]))}))}}/>}<button className={primaryClass} disabled={!quoteReady||saving||filling||result.amountProblem===true} onClick={()=>void save()}>Save draft revision</button>{result.amountProblem&&<p className="helper" data-testid="amount-fix-first">Fix the quantity or rate marked above before saving.</p>}{saving&&<p role="status">Saving draft revision…</p>}{previewing&&<p role="status">Preparing your quote…</p>}<label className={designed?"form quote-recipient":undefined}>Confirmed recipient<input ref={recipientRef} aria-label="Confirmed recipient" type="email" value={recipient} aria-invalid={recipientProblem(recipient)?true:undefined} aria-describedby={recipientProblem(recipient)?`recipient-problem-${jobId}`:undefined} onChange={e=>{recipientEdited.current=true;setRecipient(e.target.value);}}/></label>{recipientProblem(recipient)&&<p id={`recipient-problem-${jobId}`} role="alert" className={designed?"helper":undefined}>{recipientProblem(recipient)}</p>}{!readOnly&&["not_issued","previewed"].includes(delivery)&&<>{v2AddLine&&<V2QuoteAddLine jobId={jobId} ready={linesLoaded} onAdded={line=>setLines(all=>all.some(x=>x.scopeItemId===line.scopeItemId)?all:[...all,line])}/>}{v2AddLine?<V2QuotePrompts jobId={jobId} lines={lines} onAdd={async prompt=>{/* QE-01: no add before the saved quote has loaded, so an unsettled add is never sent twice. */if(!linesLoaded)return "Wait for the saved quote to load, then try again.";const added=await postAddLine(jobId,prompt.label,prompt.key);if(added.line){const line=added.line;setLines(all=>all.some(x=>x.scopeItemId===line.scopeItemId)?all:[...all,line]);}return added.notice;}}/>:<V2QuotePrompts jobId={jobId} lines={lines}/>}</>}{layoutUnsaved&&<p role="status">Save the draft revision to keep the room layout before previewing.</p>}{draftUnsaved&&!layoutUnsaved&&<p role="status" data-testid="draft-unsaved">Save the draft revision before previewing, so the preview shows these prices.</p>}{priceWording.map(x=>{const row=lines.find(l=>l.scopeItemId===x.scopeItemId&&l.included);return <div key={x.scopeItemId} role="alert" data-testid="room-price-wording"><p>{x.unit?`${x.room} is shown as one total, but the unit “${x.unit}” for “${x.description}” says a price. Change the unit, or show ${x.room} item by item.`:`${x.room} is shown as one total, but “${x.description}” says a price. Reword it for the customer, or show ${x.room} item by item.`}</p>{row&&!x.unit&&!rewording.includes(row.id)&&<button type="button" onClick={()=>setRewording(ids=>[...ids,row.id])}>Reword “{x.description}”</button>}</div>})}{rewordRows.map((row,i)=><label key={row.id} className="reword-row">Wording the customer sees<input aria-label={`Wording the customer sees, row ${i+1}`} value={row.description} required maxLength={500} onChange={e=>update(row.id,{description:e.target.value})}/></label>)}<button className={buttonClass} disabled={!partiesReady||!quoteReady||saving||!result.issuable||layoutUnsaved||draftUnsaved||priceWording.length>0} onClick={createPreview}>Preview this quote</button><FirmProfileLink/>{preview&&<section className={designed?"document-preview card card-body form":"document-preview"} aria-label="Quote preview"><h2>Quote {preview.reference||"reference unavailable"}</h2><p>Document version {preview.version}</p><p>{preview.issuerName} → {preview.partyName} · {recipient}</p>{preview.bindingId!==bindingId&&<p role="status">The customer or site changed after this preview was made, so it is out of date. Preview and approve it again before sending.</p>}{preview.signature!==signature&&<p role="status" data-testid="preview-stale">The quote changed after this preview. Save the draft revision and preview again; the figures below are the frozen preview.</p>}<p data-testid="preview-frozen-total">{preview.frozenLines??"—"} included lines · Total {preview.frozenTotalPence===null?"as shown in the PDF":pounds(preview.frozenTotalPence)}</p>{previewRooms&&<QuoteLinesByRoom document={previewRooms} gbp={pounds}/>}<button className={buttonClass} onClick={()=>void download()}>Download quote PDF</button><details><summary>Technical details</summary><p>Artifact hash <code data-testid="quote-artifact-hash">{preview.hash}</code></p></details>{/* CW-47: in the V2 pilot the builder sends the real quote from its own Send screen; the practice send and link controls stay out. */}<PracticeOnly>{practiceJob?<p className="helper" data-testid="practice-send-note">{PRACTICE_SEND_NOTE}</p>:<><button className={primaryClass} onClick={()=>void send()}>Simulate sending this quote</button><button className={buttonClass} disabled={linkBusy||!partiesReady||!hasSavedCustomerEmail||preview.signature!==signature||preview.bindingId!==bindingId} onClick={()=>void getPracticeCustomerLink()}>Get practice customer link</button>{partiesReady&&!hasSavedCustomerEmail&&<p>Add a fictional customer email in Customer and site to get a practice link.</p>}</>}</PracticeOnly>{practiceLink&&preview.signature===signature&&preview.bindingId===bindingId&&<div><label>Practice customer link — nothing emailed or texted<input readOnly value={practiceLink} onFocus={event=>event.target.select()} /></label><p>One use, expires ten minutes after issue. Changed quotes or parties, reset or revoked access will refuse this link. The customer session lasts up to one hour.</p></div>}</section>}{!preview&&shownDocument&&<section aria-label="Saved quote"><h2>Quote {shownDocument.reference||"reference unavailable"}</h2><p>Document version {shownDocument.documentVersion}</p></section>}<section aria-label="Delivery facts"><h2>Delivery facts</h2><p>Issued: {!(["not_issued","previewed"].includes(delivery))?"yes":"no"}</p><p>Provider accepted: no</p><p>Delivered: no</p><p>Customer accepted: {acceptance?(acceptance.method==="customer_portal"?"authenticated customer":"recorded by you, not confirmed by the customer"):"no"}</p><PracticeOnly>{v2AddLine&&!readOnly&&!["not_issued","previewed"].includes(delivery)&&<button className={buttonClass} disabled={linkBusy} onClick={()=>void withdrawCustomerLinks()}>Withdraw customer link</button>}</PracticeOnly>{delivery==="simulated_delivery"&&!acceptance&&<section className={designed?"card card-body form":"acceptance-card"} aria-label="Record customer acceptance"><h2>Record customer acceptance</h2><strong>{acceptanceLabel}</strong><p>You, <FirmTradingName/>, are the recorded actor. State what the customer told you; this does not authenticate them.</p><label>Stated customer<input aria-label="Stated customer" value={customer} onChange={e=>{customerEdited.current=true;setCustomer(e.target.value)}}/></label><label>Approval method<select aria-label="Approval method" value={method} onChange={e=>setMethod(e.target.value)}><option value="verbal">Verbal</option><option value="email">Email</option><option value="message">Message</option><option value="signed-paper">Signed paper (supporting evidence only)</option></select></label><label>Customer approval date<input aria-label="Customer approval date" type="date" value={acceptedDate} onChange={e=>setAcceptedDate(e.target.value)}/></label>{/* Outside review V11: the exact terms are the sent document's own total, never the lines repriced since. */}<p>Exact terms: document v{preview?.version} · {typeof preview?.frozenTotalPence==="number"?pounds(preview.frozenTotalPence):"the total on that document"}</p><p>Supporting evidence: optional; none attached in this synthetic journey.</p><button className={primaryClass} disabled={acceptanceHeld} onClick={()=>void recordAcceptance()}>Record practice acceptance</button><button className={buttonClass} disabled={acceptanceHeld} onClick={()=>void decline()}>Record customer decline</button><button className={buttonClass} disabled={acceptanceHeld} onClick={()=>void disposition("superseded")}>Supersede quote</button></section>}{acceptance&&<section className={designed?"card card-body form":"acceptance-card"} aria-label="Accepted terms"><h2>Won · accepted terms</h2><strong>{acceptanceLabel}</strong><p>{acceptance.method==="customer_portal"?(pilotModeNow()?"Accepted by your customer through the link you sent":"Customer authenticated through the practice customer link"):(pilotModeNow()?"Recorded by you":"Builder-recorded practice acceptance — not an authenticated customer signature")}</p>{acceptance.method==="customer_portal"&&<p data-testid="customer-acceptance-time">Customer acceptance recorded at <time dateTime={acceptance.acceptedAt}>{new Date(acceptance.acceptedAt).toISOString()}</time></p>}{!live&&<p data-testid="job-status">Customer said yes</p>}<p data-testid="accepted-revision">Quote {verifiedAcceptedReference||(!acceptance.documentId&&!separateWork?acceptance.documentVersion:"reference unavailable")} · {pounds(acceptance.netPence)} net</p><p>Actor: {acceptance.actor}</p><p>{acceptance.method==="customer_portal"?"Customer":"Stated customer"}: {acceptance.statedCustomerName} · {acceptance.method==="customer_portal"?"Authenticated through customer session":"Method claimed: "+acceptance.method}</p><p>Document v{acceptance.documentVersion} · Total {pounds(acceptance.totalPence)} · Date {new Date(acceptance.acceptedAt).toLocaleDateString("en-GB")}</p><p>Source evidence: {acceptance.sourceEvidence}</p><button className={buttonClass} onClick={()=>void cancelAcceptance()} disabled={live||acceptanceHeld}>Cancel pre-live acceptance</button>{!separateWork&&startControl}{!separateWork&&activationPanel}</section>}{!acceptance&&acceptanceEvents.some(x=>x.startsWith("Accepted"))&&revision>Math.max(...acceptanceEvents.map(x=>Number(x.match(/v(\d+)/)?.[1]??0)))&&<p>This quote version needs its own acceptance</p>}{acceptanceView&&<p data-testid="acceptance-effects">Platform obligations {acceptanceView.effects.platformObligations} · Settlements {acceptanceView.effects.settlements} · Recovery fees {acceptanceView.effects.recoveryFees}</p>}{acceptanceEvents.length>0&&<section aria-label="Acceptance audit history"><h2>Audit history</h2>{acceptanceEvents.map((event,index)=><p key={`${event}-${index}`}>{event}</p>)}</section>}<details><summary>Technical details</summary><p>Outbox state: {delivery}</p></details><p className={designed?"quote-delivery-state":undefined} data-testid="quote-delivery">{delivery==="queued"?"Queued — not sent":delivery==="simulated_delivery"?"Simulated delivery — nothing sent":delivery==="outcome_unknown"?"Outcome unknown — check needed":delivery==="retryable"||delivery==="failed"?"Delivery failed — check needed":"Not queued"}</p>{!pilotModeNow()&&delivery==="outcome_unknown"&&<button onClick={()=>void advance("reconcile")}>Reconcile fake receipt</button>}{!pilotModeNow()&&!["not_issued","previewed"].includes(delivery)&&<fieldset><legend>Practice only: pretend sending problems</legend><button onClick={()=>setDelivery("retryable")}>Show retryable failure</button><button onClick={()=>setDelivery("outcome_unknown")}>Show unknown outcome</button>{delivery==="queued"&&<><button onClick={()=>void advance("success")}>Continue fake worker</button><button onClick={()=>void advance("timeout")}>Simulate timeout after acceptance</button></>}</fieldset>}</section>{straight.current&&!straightNote&&<p className={designed?"quote-notice note":"quote-notice"} role="status" data-testid="straight-running">Saving your quote and opening the preview… Nothing is sent.</p>}{straightNote&&<p className={designed?"quote-notice note":"quote-notice"} role="alert" data-testid="straight-stopped">{straightNote}</p>}{staleApproval&&<p>Stale approval blocked</p>}{notice&&<p className={designed?"quote-notice note":"quote-notice"} role="status">{notice}</p>}{notice&&preview&&delivery!=="not_issued"&&notice===deliveryNotice(delivery)&&<p className="quote-sent-link"><a href={`/today?panel=sent&document=${encodeURIComponent(preview.documentId)}`}>See it in Sent</a></p>}{live&&legacyPricing&&<details open><summary>Earlier proposed pricing (v1)</summary><RecoveryGuard jobId={jobId}/></details>}<p className="fineprint">No quote operation creates a {BRAND_NAME} fee, ledger entry, or payment request.</p></aside></div></fieldset>;
// A pointer double-click can land its second activation on this newly mounted
// back button after the mobile scope-to-pricing layout change. Keep it in pricing.
return <section className={designed?"quote-editor designed-quote":"quote-editor"} hidden={hidden} aria-busy={saving||previewing||acceptancePhase==="posting"||acceptancePhase==="reading"} data-quote-ready={quoteReady?"true":"false"} data-job-id={jobId} data-scope-lineage={lines.map(x=>x.scopeItemId).join(",")}>{!partiesReady&&<p>Customer and site are required before this job can switch live.</p>}{!partiesReady&&!acceptance&&<button className={designed?primaryClass:undefined} disabled>Start this practice job</button>}<button className={designed?"btn ghost back":"back"} onClick={event=>{if(event.detail<2)back();}} disabled={saving}>← Scope review</button><p className={designed?"kicker":"eyebrow"}><PracticeOnly pilot="Pilot quote · nothing is charged">Synthetic quote · no sends or charges</PracticeOnly></p><h1>Scope confirmed</h1><p className={designed?"tag":readOnly?"status lost":"status quoting"}>{readOnly?"Did not go ahead":"Quoting"}</p>{separateWork?<details ref={quoteHistoryRef} open><summary onClick={()=>{historyManuallyOpened.current=!quoteHistoryRef.current?.open;}}>Quote history</summary>{quoteFields}</details>:quoteFields}{!readOnly&&!live&&<PilotQuoteSend jobId={jobId} disabled={draftUnsaved||saving}/>}{acceptanceRecovery}{separateWork&&acceptance&&!live&&<section className={designed?"card card-body form designed-start":undefined} aria-label="Start accepted practice job">{startControl}<p>Document version {acceptance.documentVersion}</p></section>}{separateWork&&activationPanel}{designed&&practiceTools?<div className="jgd-legacy jgd-tools">{practiceTools}</div>:practiceTools}</section>}
