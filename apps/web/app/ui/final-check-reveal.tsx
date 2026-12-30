"use client";
import { JOB_SAVED_EVENT, jobPageFetch as fetch } from "./job-page-fetch";
import {lateSourceReceiptV1} from "@jobguard/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { PILOT_PROOF_NOT_READ, PILOT_PROOF_NOT_SURE } from "./pilot-proof-not-read";
import { answerLabels, catchCommand, dispositionCommand, dispositionLabels, finalCheckReadV1, referenceChoices, revealStatus, type FinalCheckRead, type RevealAnswer, type RevealItem, FINAL_CHECK_CHANGED_EVENT } from "./final-check-reveal-view";
import { pounds } from "../lib/pounds";
import styles from "./practice-receipts.module.css";
import { closeOutCommandPath, useV2CloseOut, v2CloseOutMessage } from "./close-out-route";

const when = (value: string) => new Date(value).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" });
const answers = Object.keys(answerLabels) as RevealAnswer[];
const pendingReadNotice = "The saved final check is temporarily unavailable. We’ll keep checking for its result.";
/** CW-12: the check refreshes itself, so the manual read is only a fallback with a plain name. */
export const CHECK_AGAIN = "Check again";
const UNAVAILABLE_TEXT = "Final Check is unavailable right now. Press Check again to try again.";
export const SLOW_TEXT = "This is taking longer than usual. Press Check again to look for the result.";
/** Fast reads every 2 s for the first 2 minutes, then every 15 s until 30 minutes have passed. */
export const FAST_POLLS = 60, SLOW_POLLS = 112, FAST_MS = 2000, SLOW_MS = 15000;
export const RUNNING_DETAIL = "We're looking through this job's notes, messages, photos and bills for work you did and didn't bill. This updates by itself, and Today shows the result when it's done.";
const elapsed = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** Reveal and non-confirming answers after the lock. "Yes, extra work" waits on SV-5 Q2. */
/** `practice` false (the V2 pilot): the fictional old-evidence import is a practice tool, so it is not mounted at all. */
export function FinalCheckReveal({ jobId, designed = false, practice = true }: { jobId: string; designed?: boolean; practice?: boolean }) {
 const [savedRead, setRead] = useState<FinalCheckRead | null>(null), [disputes, setDisputes] = useState(0), [busy, setBusy] = useState(true), [error, setError] = useState(""), [requested, setRequested] = useState(false);
 const v2 = useV2CloseOut();
 const savedJob = useRef(jobId);
 const read = savedJob.current === jobId ? savedRead : null;
 const lifetime = useRef(0);
 const currentJob = useRef(jobId), epoch = useRef(0), active = useRef<AbortController | null>(null);
 const reread = useRef(false), controllers = useRef(new Set<AbortController>()), timers = useRef(new Set<ReturnType<typeof setTimeout>>());
 const writing = useRef(false), uncertain = useRef(false), state = useRef<FinalCheckRead["state"] | null>(null);
 // Work page reads: the first saved state this panel reads after it opens is not a change. Every panel beside it read
 // the same saved state as it opened, so announcing it only made each of them read again.
 const opened = useRef(false);
 currentJob.current = jobId;
 const load = useCallback(async () => {
  if (currentJob.current !== jobId) return;
  if (active.current) { reread.current = true; return; }
  const controller = new AbortController(); active.current = controller; controllers.current.add(controller);
  const requestEpoch = ++epoch.current; setBusy(true);
  let timedOut = false;
  // Each authorised phase has a bounded wait, including its response body. A locked
  // read can take up to two budgets; an unlocked read never starts the second phase.
  const readPhase = async <T,>(request: () => Promise<T>): Promise<T> => {
   let timeout: ReturnType<typeof setTimeout> | undefined;
   try {
    return await Promise.race([request(), new Promise<never>((_resolve, reject) => {
     timeout = setTimeout(() => { if (timeout) timers.current.delete(timeout); timedOut = true; reject(new Error("READ_TIMEOUT")); }, 10000); timers.current.add(timeout);
    })]);
   } finally { clearTimeout(timeout); if (timeout) timers.current.delete(timeout); }
  };
  try {
   const reading = (async () => {
    try {
     const saved = await readPhase(async () => {
      const response = await fetch(`/api/jobs/${jobId}/final-check`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(UNAVAILABLE_TEXT);
      return finalCheckReadV1.parse(await response.json());
     });
     if (timedOut || controller.signal.aborted || currentJob.current !== jobId || epoch.current !== requestEpoch) throw new Error("READ_EXPIRED");
     // The authorised unlocked projection is fixed; do not read hidden diagnostics.
     const open = saved.state === "unlocked" ? 0 : await readPhase(async () => {
      const queue = await fetch(`/api/jobs/${jobId}/final-check/disputes`, { cache: "no-store", signal: controller.signal });
      if (queue.status === 401 || queue.status === 403) throw new Error("ACCESS_UNAVAILABLE");
      return queue.ok ? (await queue.json() as unknown[]).length : 0;
     });
     return { saved, open };
    } finally { controllers.current.delete(controller); }
   })();
   // A timeout ends the UI wait. Nothing cancels the network read: late replies are discarded by the lifetime, epoch and job guards.
   const { saved, open } = await reading;
   if (currentJob.current === jobId && epoch.current === requestEpoch && !controller.signal.aborted) {
    savedJob.current = jobId; setRead(saved); setDisputes(open); setError("");
    if (saved.state === "failed" || saved.state === "unlocked" || saved.state === "completed") uncertain.current = false;
    const first = !opened.current; opened.current = true;
    if (state.current !== saved.state) {
     state.current = saved.state;
     if (!first) window.dispatchEvent(new CustomEvent(FINAL_CHECK_CHANGED_EVENT, { detail: { jobId } }));
    }
   }
  } catch {
   if (currentJob.current === jobId && epoch.current === requestEpoch) {
    if (savedJob.current === jobId && state.current === "pending") { setError(current => current === SLOW_TEXT ? current : pendingReadNotice); return; }
    setRead(null); setDisputes(0);
    // #1751 review: a failed first read is announced, so the next good read counts as a change and is announced too.
    opened.current = true;
    state.current = null; window.dispatchEvent(new CustomEvent(FINAL_CHECK_CHANGED_EVENT, { detail: { jobId } }));
    setError(UNAVAILABLE_TEXT);
   }
  } finally {
   if (active.current === controller) active.current = null;
   if (epoch.current === requestEpoch) {
    if (reread.current) { reread.current = false; void load(); }
    else setBusy(false);
   }
  }
 }, [jobId]);
 useEffect(() => {
  setRead(null); setError(""); setRequested(false); state.current = null; opened.current = false; uncertain.current = false; writing.current = false;
  const changed = (event: Event) => { if ((event as CustomEvent<{jobId?: string}>).detail?.jobId === jobId && !writing.current) void load(); };
  const focus = () => { void load(); };
  const visible = () => { if (document.visibilityState === "visible") void load(); };
  window.addEventListener(JOB_SAVED_EVENT, changed); window.addEventListener("focus", focus); document.addEventListener("visibilitychange", visible);
  void load();
  return () => { lifetime.current++; epoch.current++; reread.current = false; active.current = null; for (const timer of timers.current) clearTimeout(timer); timers.current.clear(); window.removeEventListener(JOB_SAVED_EVENT, changed); window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", visible); };
 }, [jobId, load]);
 const refreshPaused = error === SLOW_TEXT;
 const [since, setSince] = useState(0);
 useEffect(() => {
  if (read?.state !== "pending" || refreshPaused) return;
  let count = 0, timer: ReturnType<typeof setInterval> | undefined;
  const started = Date.now();
  setSince(0);
  const tick = setInterval(() => setSince(Math.floor((Date.now() - started) / 1000)), 1000);
  const poll = () => {
   if (++count > FAST_POLLS + SLOW_POLLS) { clearInterval(timer); clearInterval(tick); setError(SLOW_TEXT); return; }
   if (count === FAST_POLLS) { clearInterval(timer); timer = setInterval(poll, SLOW_MS); }
   if (!writing.current && !active.current) void load();
  };
  timer = setInterval(poll, FAST_MS);
  return () => { clearInterval(timer); clearInterval(tick); };
 }, [read?.state, refreshPaused, load]);
 // A lost reply cannot permit another POST until a saved read establishes no admission.
 const requestRun = async () => {
  if (busy || writing.current || uncertain.current) return;
  const generation = lifetime.current;
  writing.current = true; uncertain.current = true; setBusy(true); setError("");
  let refusal = "";
  try {
   const response = await fetch(closeOutCommandPath(jobId, v2, "final-check/runs"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: "final-check-run.request.v1" }) });
   if (currentJob.current !== jobId || lifetime.current !== generation) return;
   if (response.ok) setRequested(true);
   else {
    if (response.status >= 500) throw new Error("UNKNOWN_REQUEST_OUTCOME");
    const body = await response.json();
    if (body.code !== "FINAL_CHECK_PENDING") refusal = (v2 && v2CloseOutMessage(String(body.code))) || "The server refused this restart. Some older checks cannot be restarted here. The saved bill is unchanged.";
   }
  } catch { refusal = "The request result is unknown. Check the saved final check before trying again."; }
  finally {
   if (currentJob.current === jobId && lifetime.current === generation) { writing.current = false; await load(); if (refusal && currentJob.current === jobId && lifetime.current === generation) setError(refusal); }
  }
 };
 const answer = async (revealed: RevealItem, choice: RevealAnswer | "extra_work", referenceId: string | null) => {
  if (!read || busy || writing.current) return;
  const generation = lifetime.current;
  writing.current = true; setBusy(true); setError("");
  let message = "";
  try {
   const [path, body] = choice === "extra_work" ? ["catches", catchCommand(read, revealed, crypto.randomUUID())] : ["dispositions", dispositionCommand(read, revealed, choice, referenceId, crypto.randomUUID())];
   const response = await fetch(`/api/jobs/${jobId}/final-check/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
   if (!response.ok) message = response.status === 409 ? "This item changed. The saved check has been reloaded; answer again." : "The answer was refused. Nothing was changed.";
  } catch { message = "The result is unknown. The saved check has been reloaded; check it before answering again."; }
  finally {
   if (currentJob.current === jobId && lifetime.current === generation) {
    writing.current = false; await load(); if (message && currentJob.current === jobId && lifetime.current === generation) setError(message);
   }
  }
 };
 return <section id="final-check" tabIndex={designed ? -1 : undefined} className={designed ? "card card-body designed-check-reveal" : styles.panel} aria-labelledby="final-check-title" aria-busy={busy} data-testid="final-check-reveal">
  <h2 id="final-check-title">Complete Works' final check</h2>
  {error && <p role={error === pendingReadNotice ? "status" : "alert"}>{error}</p>}
  {read && <>
   <p role="status" data-testid="final-check-status">{revealStatus(read)}</p>
   {read.state === "completed" && (read.notRead ?? 0) > 0 && <p className="note" data-testid="pilot-proof-not-read">{PILOT_PROOF_NOT_READ}</p>}
   {read.state === "completed" && read.items.length > 0 && read.notReadUnknown && !((read.notRead ?? 0) > 0) && <p className="note" data-testid="final-check-not-sure">{PILOT_PROOF_NOT_SURE}</p>}
   {read.state === "pending" && !refreshPaused && <p data-testid="final-check-progress">{RUNNING_DETAIL} <span aria-hidden="true">Checking for {elapsed(since)}.</span></p>}
   {(read.state === "pending" || read.state === "failed") && read.lockId && <p className={designed ? "work-actions" : undefined}>
    <button className={designed ? "btn primary" : undefined} type="button" disabled={busy || uncertain.current} onClick={() => void requestRun()}>{practice ? "Run the final check (practice)" : "Run the final check"}</button>
    {read.state === "failed" && <button className={designed ? "btn" : undefined} type="button" disabled={busy || uncertain.current} onClick={() => void requestRun()}>Try again</button>}
    {requested && <span data-testid="final-check-run-requested"> Asked for. The saved final check will update here.</span>}
   </p>}
   {practice && read.lockId && <HistoricalEvidence key={jobId} jobId={jobId} onSaved={load} designed={designed}/>}
   {read.state === "completed" && read.items.map(revealed => <Item key={revealed.signalId} revealed={revealed} read={read} busy={busy} onAnswer={answer} designed={designed}/>)}
   {(read.postLockItems ?? []).length > 0 && <>
    <h3>Found after the lock</h3>
    <p>Evidence that arrived after you completed the final account. You can use it, but it never earns Complete Works a fee.</p>
    {read.postLockItems!.map(found => <article key={found.signalId} className={designed ? "check-evidence" : styles.movement} data-testid="final-check-post-lock" data-signal-id={found.signalId}><strong>{found.description}</strong>
     <ul>{(found.evidence ?? []).map(e => <li key={e.id}>{e.source ?? "Evidence"} received {when(e.receivedAt)}</li>)}</ul></article>)}
   </>}
   {disputes > 0 && <p data-testid="final-check-disputes">{disputes === 1 ? "1 answer is" : `${disputes} answers are`} disputed: paused with no fee until an independent review exists.</p>}
  </>}
  <button className={designed ? "btn" : undefined} type="button" disabled={busy} onClick={() => void load()}>{CHECK_AGAIN}</button>
 </section>;
}

function Item({ revealed, read, busy, onAnswer, designed }: { designed: boolean; revealed: RevealItem; read: FinalCheckRead; busy: boolean; onAnswer: (revealed: RevealItem, choice: RevealAnswer | "extra_work", referenceId: string | null) => Promise<void> }) {
 const [choice, setChoice] = useState<RevealAnswer>("already_included");
 const choices = referenceChoices(choice, read.lockedLines ?? []);
 const [reference, setReference] = useState("");
 const needsReference = choice === "already_included" || choice === "in_original_scope";
 const select = `answer-${revealed.signalId}`, ref = `reference-${revealed.signalId}`;
 return <article className={designed ? "check-evidence" : styles.movement} data-testid="final-check-item" data-signal-id={revealed.signalId}>
  <h3>{revealed.description}</h3>
  <p data-testid="final-check-estimate">{revealed.estimatedValuePence == null ? "Needs a price" : `Estimated extra: ${pounds(revealed.estimatedValuePence)}`}</p>
  <p>Proposal only — price and approve this extra before billing. This is not charged, recovered or invoiced money.</p>
  <ul aria-label="Evidence and dates">{(revealed.evidence ?? []).map(e => <li key={e.id}>{e.source ?? "Evidence"} received {when(e.receivedAt)}{e.evidenceAfterLock ? " (after the lock: not fee-eligible)" : ""}</li>)}</ul>
  <p>Checked against {revealed.comparisons.lockedLineIds.length} locked lines and {revealed.comparisons.baselineItemIds.length} original quote items: no match found.</p>
  {revealed.disposition ? <p data-testid="final-check-disposition">Your answer: {dispositionLabels[revealed.disposition] ?? revealed.disposition}</p> : <>
   <button className={designed ? "btn primary" : undefined} type="button" disabled={busy} onClick={() => void onAnswer(revealed, "extra_work", null)}>Yes — this was extra work</button>
   <p>This adds it to your extras as a draft for you to price and approve. Nothing is charged until your customer approves.</p>
   <div className={styles.actions}>
    <div className={styles.field}><label htmlFor={select}>Or answer</label><select id={select} value={choice} disabled={busy} onChange={e => { setChoice(e.target.value as RevealAnswer); setReference(""); }}>{answers.map(a => <option key={a} value={a}>{answerLabels[a]}</option>)}</select></div>
    {needsReference && <div className={styles.field}><label htmlFor={ref}>{choice === "already_included" ? "Which locked line?" : "Which original quote item?"}</label>
     <select id={ref} value={reference} disabled={busy} onChange={e => setReference(e.target.value)}><option value="">Choose one</option>{choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}</select></div>}
    <button className={designed ? "btn" : undefined} type="button" disabled={busy || (needsReference && reference === "")} onClick={() => void onAnswer(revealed, choice, needsReference ? reference : null)}>Save answer</button>
   </div>
  </>}
 </article>;
}

/** Historical import is intentionally separate from the diary and customer-message controls. */
function HistoricalEvidence({jobId,onSaved,designed=false}:{jobId:string;onSaved:()=>Promise<void>;designed?:boolean}) {
 const [name,setName]=useState(""),[text,setText]=useState(""),[date,setDate]=useState("");
 const [busy,setBusy]=useState(false),[message,setMessage]=useState("");
 const [saved,setSaved]=useState<ReturnType<typeof lateSourceReceiptV1.parse>[]>([]);
 const loadHistory=useCallback(async()=>{
  const response=await fetch(`/api/jobs/${jobId}/historical-evidence`,{cache:"no-store"});
  if(!response.ok)throw new Error("Imported evidence could not load.");
  const raw:unknown=await response.json();
  if(!Array.isArray(raw))throw new Error("Imported evidence could not load.");
  setSaved(raw.map(row=>lateSourceReceiptV1.parse(row)));
 },[jobId]);
 useEffect(()=>{setSaved([]);void loadHistory().catch(()=>setMessage("Imported evidence could not load."));},[loadHistory]);
 const pending=useRef<{key:string;commandId:string}|null>(null);
 const save=async()=>{
  if(busy||!name.trim()||!text.trim()||!date)return;
  const statedSentAt=new Date(date).toISOString(),key=JSON.stringify([jobId,name,text,statedSentAt]);
  if(pending.current?.key!==key)pending.current={key,commandId:crypto.randomUUID()};
  setBusy(true);setMessage("");
  try {
   const response=await fetch(`/api/jobs/${jobId}/historical-evidence`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    version:"late-source-import.v1",commandId:pending.current.commandId,fictionalCustomer:{kind:"named_fictional_customer",name},text,statedSentAt})});
   if(!response.ok){setMessage("Import refused. Use an old message dated before the final-account lock.");return;}
   lateSourceReceiptV1.parse(await response.json());
   setMessage("Evidence saved. The practice worker will examine it; press Check again in about a minute. It can never earn Complete Works a fee.");
   setText("");pending.current=null;await loadHistory();await onSaved();
  } catch {setMessage("The result is unknown. Retry the same import to check its saved receipt.");}
  finally {setBusy(false);}
 };
 return <fieldset disabled={busy} data-testid="historical-evidence-import"><legend>Import old evidence (practice)</legend>
  <p>File an old fictional message as evidence only. Its stated date cannot change when Complete Works received it.</p>
  <label>Fictional sender<input value={name} maxLength={160} onChange={e=>setName(e.target.value)}/></label>
  <label>Stated message date<input type="datetime-local" value={date} onChange={e=>setDate(e.target.value)}/></label>
  <label>Old fictional message<textarea value={text} maxLength={8000} onChange={e=>setText(e.target.value)}/></label>
  <button className={designed ? "btn" : undefined} type="button" disabled={busy||!name.trim()||!text.trim()||!date} onClick={()=>void save()}>Import as evidence only</button>
  {message&&<p role="status">{message}</p>}
  {saved.map(source=><details key={source.record.id} data-testid="imported-historical-message"><summary>Old message from {source.record.fictionalCustomer.name}</summary>
   <p>{source.record.text}</p><p>Stated message date: {when(source.statedSentAt)}. Received by Complete Works: {when(source.record.evidence.serverReceivedAt)}.</p>
  </details>)}
 </fieldset>;
}
