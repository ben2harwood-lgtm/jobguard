"use client";
import { LocalDictation } from "./local-dictation";
import { noteDraft, usePhone, usePhoneDraft } from "./phone-capture";
import { failed, type PhoneStore } from "./phone-store";
import { JOB_SAVED_EVENT, jobPageFetch as fetch } from "./job-page-fetch";
import { useCallback, useEffect, useRef, useState } from "react";
import { LINKED_JOB_COPY, customerMessageInputV1, customerMessageReadV1, diaryInputV1, diaryReadV1, type CustomerMessageRead, type DiaryRead } from "@jobguard/core";
import styles from "./practice-receipts.module.css";
import { BRAND_NAME } from "../brand";

const when = (value: string) => new Date(value).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" });
type Kind = "diary" | "customer-messages";
const refusal = (status: number, code: string | undefined) =>
 code === "POST_LOCK_WORK_REQUIRES_LINKED_JOB" ? `${LINKED_JOB_COPY}. This job's final account is locked.` :
 code === "METER_UPGRADE_REQUIRED" ? "Your plan has no room for another job on site. Review your jobs or upgrade your plan, then try again." :
 code === "METER_PROJECTION_MISMATCH" ? "This job needs checking. Reload the job and try again. Your note has not been saved." :
 code === "JOB_WORK_CLOSED" ? "Work on this job is closed. Your note has not been saved." :
 code === "JOB_NOT_LIVE" ? "Notes and messages can only be added while the job is live." :
 status === 409 ? "That save conflicted with an earlier one. The saved list has been reloaded." :
 "It was not saved. Nothing was changed.";

/** Shared load/save for one source list; the server picks actor, tenant, time and hashes. */
function useSource<T>(jobId: string, kind: Kind, parse: (raw: unknown) => T) {
 const [view, setView] = useState<T | null>(null), [busy, setBusy] = useState(true), [error, setError] = useState("");
 const currentJob = useRef(jobId), epoch = useRef(0), pending = useRef<Record<string, unknown> | null>(null);
 currentJob.current = jobId;
 const load = useCallback(async () => {
  const requestEpoch = ++epoch.current; setBusy(true);
  try {
   const response = await fetch(`/api/jobs/${jobId}/${kind}`, { cache: "no-store" });
   if (!response.ok) throw new Error("Could not load. Try again.");
   const saved = parse(await response.json());
   if (currentJob.current === jobId && epoch.current === requestEpoch) setView(saved);
  } catch (e) { if (currentJob.current === jobId && epoch.current === requestEpoch) { setView(null); setError(e instanceof Error ? e.message : "Could not load."); } }
  finally { if (epoch.current === requestEpoch) setBusy(false); }
 // parse wraps a module-level schema; only the job and kind select the request.
 }, [jobId, kind]);
 useEffect(() => { pending.current = null; setView(null); setError(""); void load(); return () => { epoch.current++; }; }, [load]);
 // A retry after an unknown outcome resends the same command id.
 const save = async (command: Record<string, unknown>) => {
  if (busy || (pending.current && pending.current !== command)) return false;
  const saveEpoch = ++epoch.current;
  pending.current = command; setBusy(true); setError("");
  let saved = false;
  try {
   const response = await fetch(`/api/jobs/${jobId}/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
   if (currentJob.current !== jobId || epoch.current !== saveEpoch) return false;
   if (!response.ok) { const body = await response.json().catch(() => ({})) as { code?: string }; pending.current = null; setError(refusal(response.status, body.code)); }
   else { pending.current = null; saved = true; }
  } catch { if (currentJob.current !== jobId || epoch.current !== saveEpoch) return false; setError("The result is unknown. Retry the same save, or reload the list first."); }
  await load();
  return saved;
 };
 return { view, busy, error, load, save, pending };
}

type DiaryProps = { jobId: string; extrasHref?: string };
export function ConnectedDiary(props: DiaryProps) {
 return <JobDiary {...props} phone={usePhone()}/>;
}
export function JobDiary({ jobId, extrasHref, phone = null }: DiaryProps & { phone?: PhoneStore | null }) {
 const { view, busy, error, save, pending, load } = useSource<DiaryRead>(jobId, "diary", raw => diaryReadV1.parse(raw));
 const [onSite, setOnSite] = useState(false);
 const [text, setText] = useState(""), [mode, setMode] = useState<"typed" | "dictated_text">("typed");
 const [saving, setSaving] = useState(false), [phoneError, setPhoneError] = useState("");
 const [dictation, setDictation] = useState(0), [hearing, setHearing] = useState(false);
 const draft = usePhoneDraft(phone, jobId + ":diary", noteDraft, text ? { text, mode, onSite } : null,
  saved => { setText(saved.text); setMode(saved.mode); setOnSite(saved.onSite); });
 const blocked = busy || saving || draft.loading;
 useEffect(() => {
  if (!phone) return;
  const refresh = (event: Event) => {
   const detail = (event as CustomEvent).detail;
   if (detail?.jobId === jobId && detail.phoneCapture === "job-diary-input.v1") void load();
  };
  window.addEventListener(JOB_SAVED_EVENT, refresh);
  return () => window.removeEventListener(JOB_SAVED_EVENT, refresh);
 }, [phone, jobId, load]);
 // CW-03: the stored diary notice still names the old product; show the current brand (display only, the API keeps it).
 const notice = view?.notice.replaceAll("JobGuard", BRAND_NAME) ?? "";
 const extrasLabel = "Log an extra", extrasIndex = notice.indexOf(extrasLabel);
 const submit = async (retry: boolean) => {
  const command = retry && pending.current ? pending.current : diaryInputV1.parse({ version: "job-diary-input.v1", commandId: crypto.randomUUID(), entryMode: mode, onSite, text });
  if (phone) {
   setSaving(true); setPhoneError("");
   try {
    await phone.queue(jobId, command, draft.name);
    setText(""); setOnSite(false); setMode("typed"); setDictation(n => n + 1);
   } catch { setPhoneError(failed); }
   finally { setSaving(false); }
  } else if (await save(command)) { setText(""); setOnSite(false); }
 };
 return <section id="job-diary" className={styles.panel} aria-labelledby="job-diary-title" aria-busy={busy} data-testid="job-diary">
  <h2 id="job-diary-title">Job diary</h2>
  {view && <p data-testid="diary-notice">{extrasHref && extrasIndex >= 0 ? <>{notice.slice(0, extrasIndex)}<a href={extrasHref}>{extrasLabel}</a>{notice.slice(extrasIndex + extrasLabel.length)}</> : notice}</p>}
  {error && <p role="alert">{error}</p>}
  {phone && <LocalDictation key={dictation} startLabel="Say a note" submitLabel="Save note" applyDisabled={blocked}
    onPending={setHearing} onUse={words => {
     const next = text ? text + "\n" + words : words;
     if (next.length > 8000) { setPhoneError("The note is too long. Use fewer words."); return; }
     setText(next); setMode("dictated_text"); setPhoneError(""); setDictation(n => n + 1);
    }}/>}
  {(phoneError || draft.notice) && <p role="status">{phoneError || draft.notice}</p>}
  <div className={styles.field}><label htmlFor="diary-text">Note</label><textarea id="diary-text" value={text} maxLength={8000} disabled={blocked} onChange={e => setText(e.target.value)}/></div>
  <div className={styles.actions}>
   <div className={styles.field}><label htmlFor="diary-mode">How it was written</label><select id="diary-mode" value={mode} disabled={blocked} onChange={e => setMode(e.target.value as "typed" | "dictated_text")}><option value="typed">Typed</option><option value="dictated_text">Dictated, then checked</option></select></div>
   <label><input type="checkbox" disabled={blocked} checked={onSite} onChange={e => setOnSite(e.target.checked)}/> Written on site</label>
   <button type="button" style={phone ? { minHeight: 48 } : undefined} disabled={blocked || hearing || !!pending.current || text.trim() === ""} onClick={() => void submit(false)}>Save note</button>
   {pending.current && !busy && <button type="button" onClick={() => void submit(true)}>Retry the same save</button>}
  </div>
  <ol>{view?.entries.map(entry => <li key={entry.id} data-testid="diary-entry" data-entry-id={entry.id}><p style={{ whiteSpace: "pre-wrap" }}>{entry.text}</p><small>{entry.entryMode === "typed" ? "Typed" : "Dictated"} · {when(entry.evidence.serverReceivedAt)}</small></li>)}</ol>
 </section>;
}

export function CustomerMessages({ jobId }: { jobId: string }) {
 const { view, busy, error, save, pending } = useSource<CustomerMessageRead>(jobId, "customer-messages", raw => customerMessageReadV1.parse(raw));
 const [text, setText] = useState(""), [name, setName] = useState("");
 const submit = async (retry: boolean) => {
  const command = retry && pending.current ? pending.current : customerMessageInputV1.parse({ version: "customer-message-input.v1", commandId: crypto.randomUUID(), fictionalCustomer: { kind: "named_fictional_customer", name }, text });
  if (await save(command)) setText("");
 };
 return <section id="customer-messages" className={styles.panel} aria-labelledby="customer-messages-title" aria-busy={busy} data-testid="customer-messages">
  <h2 id="customer-messages-title">Customer messages</h2>
  <p>Practice sandbox: you type a message as a made-up customer. Nothing is sent to anyone.</p>
  {error && <p role="alert">{error}</p>}
  <div className={styles.actions}>
   <div className={styles.field}><label htmlFor="message-name">Made-up customer name</label><input id="message-name" value={name} maxLength={160} disabled={busy} onChange={e => setName(e.target.value)}/></div>
   <div className={styles.field}><label htmlFor="message-text">Message</label><textarea id="message-text" value={text} maxLength={8000} disabled={busy} onChange={e => setText(e.target.value)}/></div>
   <button type="button" disabled={busy || !!pending.current || text.trim() === "" || name.trim() === ""} onClick={() => void submit(false)}>Save message</button>
   {pending.current && !busy && <button type="button" onClick={() => void submit(true)}>Retry the same save</button>}
  </div>
  <ol>{view?.messages.map(message => <li key={message.id} data-testid="customer-message" data-message-id={message.id}><strong>{message.fictionalCustomer.name}</strong><p style={{ whiteSpace: "pre-wrap" }}>{message.text}</p><small>{when(message.evidence.serverReceivedAt)} · Evidence {message.evidence.id} · SHA-256 {message.evidence.sha256} · Version {message.evidence.objectVersionId}</small></li>)}</ol>
 </section>;
}
