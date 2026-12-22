"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { sessionChanged } from "../lib/page-session-client";

const decisionV1 = z.object({
  id: z.string().min(1), findingId: z.string().min(1), fingerprint: z.string().min(1),
  jobId: z.guid(), jobLabel: z.string(), title: z.string(), detail: z.string(),
  classification: z.enum(["mandatory", "advisory"]), resolution: z.enum(["open", "dismissed"]),
  source: z.object({ type: z.string(), subjectRef: z.string(), snapshotRevision: z.int().nonnegative() }),
  rule: z.object({ id: z.string(), version: z.string() }),
  actionHref: z.string(), authorizedAction: z.boolean(),
}).refine(row => row.actionHref === `/jobs/${row.jobId}#work-proof` || row.actionHref === `/jobs/${row.jobId}#materials-review`);
const count = z.int().nonnegative();
const inboxV1 = z.object({
  version: z.literal("decision-inbox.v1"), decisions: z.array(decisionV1),
  counts: z.object({ mandatory: count, advisory: count, pending: count }),
});
export type DecisionView = z.infer<typeof decisionV1>;
type Inbox = z.infer<typeof inboxV1>;
// `pageSession` (designed Check page) binds every read and dismissal to the session the page was loaded under, so after
// another tab signs in as someone else this inbox is refused instead of showing, or acting on, that session's decisions.
export function DecisionInbox({close,tenantId,onCounts,pageSession}:{close:()=>void;tenantId:string;onCounts:(counts:Inbox["counts"])=>void;pageSession?:string|undefined}) {
 const bound:Record<string,string>=pageSession?{"x-jobguard-page-session":pageSession}:{};
 const generation=useRef(0);
 const [view,setView]=useState<Inbox|null>(null),[selected,setSelected]=useState<DecisionView|null>(null),[message,setMessage]=useState(""),[error,setError]=useState("");
 // Designed page: a revalidation (tab return) hides the list and selection until a bound read succeeds again, and any
 // refusal or failure leaves them hidden. The classic screen (no pageSession) keeps its old behaviour.
 const hide=useCallback(()=>{setView(null);setSelected(null)},[]);
 const load = useCallback(async (revalidate = false) => {
   const run = ++generation.current;
   setError("");
   if (revalidate) hide();
   let response: Response | undefined;
   try {
     response = await fetch(`/api/decisions?tenantId=${encodeURIComponent(tenantId)}`, { cache: "no-store", headers: bound });
     if (run !== generation.current) return;
     if (!response.ok) {
       const changed = await sessionChanged(response, pageSession);
       if (run !== generation.current) return;
       if (pageSession || changed) hide();
       setError(changed ? "You signed in to a different account in another tab. Reload this page to see that account’s decisions."
         : pageSession && response.status === 401 ? "You are signed out. Sign in again to see decisions." : "Decisions could not load");
       return;
     }
     const next = inboxV1.parse(await response.json());
     if (run !== generation.current) return;
     setView(next);
     onCounts(next.counts);
     setSelected(current => next.decisions.find(x => x.id === current?.id) ?? null);
   } catch {
     if (run !== generation.current) return;
     if (pageSession || response) hide();
     setError("Decisions could not load");
   }
 }, [tenantId, onCounts, pageSession, hide]);
 useEffect(()=>{void load()},[load]);
 // On the designed Check page, coming back to the tab checks again (selection cleared first), so a switch in another
 // tab never leaves the previous session's decision on screen.
 useEffect(()=>{if(!pageSession)return;const again=()=>{if(document.visibilityState!=="hidden")void load(true)};window.addEventListener("focus",again);document.addEventListener("visibilitychange",again);return()=>{window.removeEventListener("focus",again);document.removeEventListener("visibilitychange",again)}},[load,pageSession]);
 async function dismiss() {
   if (!selected) return;
   const response = await fetch("/api/decisions", {
     method: "POST", headers: { "content-type": "application/json", ...bound },
     body: JSON.stringify({ version: "decision-resolution-command.v1", commandId: crypto.randomUUID(), tenantId,
       decisionId: selected.id, findingFingerprint: selected.fingerprint, resolution: "dismissed",
       expectedSnapshotRevision: selected.source.snapshotRevision }),
   });
   if (pageSession && response.status === 401) {
     generation.current++; hide();
     setError("You are signed out. Nothing was dismissed. Sign in again to see decisions.");
     return;
   }
   if (await sessionChanged(response, pageSession)) {
     generation.current++; hide();
     setError("You signed in to a different account in another tab. Nothing was dismissed. Reload this page.");
     return;
   }
   if (!response.ok) { setError("This decision could not be dismissed"); return; }
   const result = await response.json().catch(() => null);
   setMessage(typeof result?.label === "string" ? result.label : "");
   await load();
 }
 return <section className="decision-page"><button className="back" onClick={close}>← Jobs</button><p className="eyebrow">Deterministic checks · synthetic data</p><h1>Decision Inbox</h1><p>Only decisions produced from this workspace&apos;s persisted job facts. Nothing here sends, orders, creates proof or charges automatically.</p>{error&&<p role="alert" tabIndex={-1}>{error}</p>}<div className="decision-totals"><span>Mandatory <strong data-testid="mandatory-decision-count">{view?.counts.mandatory??0}</strong></span><span>Advisory <strong data-testid="advisory-decision-count">{view?.counts.advisory??0}</strong></span></div><div className="decision-layout"><div className="decision-list" aria-label="Decision list">{view?.decisions.map(item=><button key={item.id} className={selected?.id===item.id?"selected":""} onClick={()=>{setSelected(item);setMessage("")}}><span className={`decision-kind ${item.classification}`}>{item.classification}</span><strong>{item.title}</strong><span>{item.jobLabel} · {item.resolution}</span></button>)}{view&&view.decisions.length===0&&<p>No decisions need attention in this workspace.</p>}</div><article className="decision-detail">{selected?<><span className={`decision-kind ${selected.classification}`}>{selected.classification}</span><h2>{selected.title}</h2><p>{selected.detail}</p><dl className="decision-source"><div><dt>Actual source</dt><dd>{selected.source.type}</dd></div><div><dt>Subject</dt><dd data-testid="decision-source-ref">{selected.source.subjectRef}</dd></div><div><dt>Source revision</dt><dd>{selected.source.snapshotRevision}</dd></div><div><dt>Rule</dt><dd data-testid="decision-rule">{selected.rule.id}</dd></div><div><dt>Rule version</dt><dd data-testid="decision-rule-version">{selected.rule.version}</dd></div><div><dt>Outbound action authorized</dt><dd>{selected.authorizedAction?"Yes":"No"}</dd></div></dl>{selected.classification==="advisory"&&selected.resolution==="open"?<button className="secondary" onClick={()=>void dismiss()}>Dismiss suggestion</button>:selected.classification==="mandatory"?<p className="blocker">Mandatory blockers cannot be suppressed by value, confidence, or advisory budget.</p>:null}<Link className="decision-action" href={selected.actionHref}>Go to required action</Link>{selected.resolution==="dismissed"&&!message&&<p>Dismissed — no action authorized</p>}<p aria-live="polite">{message}</p></>:<><h2>Select a decision</h2><p>Open an item to inspect its persisted source and versioned rule.</p></>}</article></div></section>
}
