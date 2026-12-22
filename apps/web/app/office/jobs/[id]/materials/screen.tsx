"use client";
import Link from "next/link";
import React, { useState, type FormEvent } from "react";
import { storesFields, useStoresSend } from "../../../../contractor/jobs/[id]/materials-issues/materials-issues";
import frame from "../../../office.module.css";
import styles from "./screen.module.css";

export type Answer =
  | { kind: "saved" } | { kind: "found"; count: number } | { kind: "nothing" } | { kind: "hold" }
  | { kind: "problem"; words: string };

export function answerFor(action: "materials" | "evaluate", ok: boolean, result: Record<string, unknown>): Answer {
  if (!ok) {
    const code = result.code;
    if (code === "NOT_FOUND") return { kind: "problem", words: action === "materials" ? "You can't add stores records on this job." : "You can't run this check on this job." };
    if (code === "UNAUTHENTICATED") return { kind: "problem", words: "Sign in to your practice company again." };
    if (code === "PROMPT_CONFLICT") return { kind: "problem", words: "That stores reference was already used with different details. Check the first record." };
    if (code === "JOB_NOT_LIVE") return { kind: "problem", words: "This job is closed, so nothing can be added." };
    if (typeof code === "string") return { kind: "problem", words: "That wasn't accepted. Check the details." };
    return { kind: "problem", words: "We couldn't tell if that saved. Press again: it won't be counted twice." };
  }
  if (typeof result.quarantinedComparisons === "number" && result.quarantinedComparisons > 0) return { kind: "hold" };
  if (action === "materials") return { kind: "saved" };
  const count = Array.isArray(result.promptIds) ? result.promptIds.length : 0;
  return count ? { kind: "found", count } : { kind: "nothing" };
}

export function AnswerCard({ answer, jobId }: { answer: Answer; jobId: string }) {
  if (answer.kind === "problem") return <p role="alert" className={styles.problem}>{answer.words}</p>;
  return <div role="status" className={`${frame.card} ${styles.answer}`}>
    {answer.kind === "saved" && <p><strong>Saved.</strong> Now check it against the order.</p>}
    {answer.kind === "hold" && <p><strong>We can&apos;t compare this yet,</strong> because something was brought back or put right. The record is kept.</p>}
    {answer.kind === "nothing" && <><p><strong>Nothing above the order was found.</strong></p>
      <p className={styles.quiet}>A record can only be compared when its work code and unit match the order.</p></>}
    {answer.kind === "found" && <Link className={frame.row} href={`/contractor/jobs/${jobId}/possible-extras`} prefetch={false}>
      <span><strong>{answer.count} possible {answer.count === 1 ? "extra" : "extras"} found.</strong><span className={frame.line}>A supervisor looks at it next.</span></span>
      <span aria-hidden="true" className={frame.chevron}>›</span></Link>}
  </div>;
}

const fields = [
  ["workIdentity", "Work code", 200], ["unit", "Unit, as on the order", 200], ["quantity", "How many", 25],
  ["sourceId", "Stores' own reference", 200], ["eventId", "Line on the stores note", 200],
] as const;

export function Materials({ jobId }: { jobId: string }) {
  const post = useStoresSend(jobId);
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [answer, setAnswer] = useState<Answer | null>(null);
  async function send(action: "materials" | "evaluate", values: Record<string, string>) {
    setBusy(true); setAnswer(null);
    const { ok, result } = await post(action, values);
    const next = answerFor(action, ok, result);
    setAnswer(next); setBusy(false);
    if (ok && action === "materials") setOpen(false);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = storesFields(new FormData(event.currentTarget));
    if (!values) { setAnswer({ kind: "problem", words: "Choose a date from 1970 onwards." }); return; }
    void send("materials", values);
  }
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ Checks on one job</Link></p>
    <h1 className={frame.heading}>Did stores send more than the order?</h1>
    <p className={frame.under}>Add what stores recorded, then check it.</p>
    {answer && <AnswerCard answer={answer} jobId={jobId}/>}
    {open ? <form onSubmit={submit} className={`${frame.card} ${styles.form}`} aria-labelledby="stores-title">
      <h2 id="stores-title">Add a stores record</h2>
      <fieldset disabled={busy}><legend className={styles.hidden}>Stores record</legend>
        <label>What happened<select name="kind"><option value="issue">Sent to the job</option><option value="return">Brought back</option><option value="correction">Put a record right</option></select></label>
        {fields.map(([name, label, length]) => <label key={name}>{label}<input name={name} required maxLength={length} inputMode={name === "quantity" ? "decimal" : "text"}/></label>)}
        <label>Date<input name="date" type="date" min="1970-01-01" required/></label>
        <div className={styles.actions}><button type="submit" className={`${frame.button} ${styles.main}`}>{busy ? "Saving…" : "Save the record"}</button>
          <button type="button" className={`${frame.quiet} ${styles.other}`} onClick={() => setOpen(false)}>Not now</button></div>
      </fieldset>
    </form> : null}
    <div className={styles.actions}>
      {!open && <button type="button" className={`${frame.button} ${styles.main}`} disabled={busy} onClick={() => { setOpen(true); setAnswer(null); }}>Add a stores record</button>}
      <button type="button" className={`${frame.quiet} ${styles.other}`} disabled={busy} onClick={() => void send("evaluate", {})}>Check against the order</button>
    </div>
  </div>;
}
