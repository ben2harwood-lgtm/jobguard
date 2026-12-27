"use client";
import Link from "next/link";
import React, { useEffect, useState, type FormEvent } from "react";
import { siteOrderLinesV1, workOrderOverviewV1, workOrderRevisionsV1 } from "@jobguard/core";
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
      <span><strong>{answer.count === 1 ? "One possible extra found." : `${answer.count} possible extras found.`}</strong><span className={frame.line}>A supervisor looks at it next.</span></span>
      <span aria-hidden="true" className={frame.chevron}>›</span></Link>}
  </div>;
}

export type Line = { code: string; unit: string; quantity: string | null };
export type Order = { id: string; reference: string; lines: Line[] };
export type Added = { kind: string; quantity: string; unit: string; code: string; reference: string; line: string; date: string };
const other = "other";
const plain = (quantity: string) => quantity.includes(".") ? quantity.replace(/\.?0+$/u, "") : quantity;

/** Each work code and unit once. A quantity is shown only when the order says it on a single line: nothing is added up here. */
export function orderLines(lines: readonly { sorCode: string; unit: string; quantity: string }[]): Line[] {
  const found = new Map<string, Line>();
  for (const line of lines) {
    const key = JSON.stringify([line.sorCode, line.unit]);
    found.set(key, { code: line.sorCode, unit: line.unit, quantity: found.has(key) ? null : line.quantity });
  }
  return [...found.values()];
}

/** The job's own order lines, as the site team reads them: for people who may not open the whole order. */
async function siteLines(jobId: string, read: typeof fetch): Promise<Line[]> {
  try {
    const response = await read(`/api/contractor/jobs/${encodeURIComponent(jobId)}/order-lines`, { cache: "no-store" });
    const parsed = response.ok ? siteOrderLinesV1.safeParse(await response.json()) : null;
    return parsed?.success && parsed.data.jobId === jobId ? orderLines(parsed.data.lines) : [];
  } catch { return []; }
}

/** The job's order and its current lines, when this person may read them; otherwise the two boxes are typed by hand. */
export async function loadOrder(jobId: string, read: typeof fetch = fetch): Promise<Order | null> {
  const fallback = async (order?: { id: string; reference: string }) => {
    const lines = await siteLines(jobId, read);
    return order || lines.length ? { id: order?.id ?? "", reference: order?.reference ?? "", lines } : null;
  };
  try {
    const list = await read("/api/contractor/work-order-imports", { cache: "no-store" });
    if (!list.ok) return fallback();
    const order = workOrderOverviewV1.parse(await list.json()).orders.find(item => item.jobId === jobId);
    if (!order) return fallback();
    const detail = await read(`/api/contractor/work-orders/${order.id}/revisions`, { cache: "no-store" });
    if (!detail.ok) return fallback(order);
    const found = workOrderRevisionsV1.parse(await detail.json());
    return { id: order.id, reference: order.reference, lines: orderLines(found.revisions.find(item => item.revision === found.currentRevision)?.lines ?? []) };
  } catch { return fallback(); }
}

const happened: Record<string, string> = { issue: "Sent to the job", return: "Brought back", correction: "Record put right" };
const day = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

export function AddedList({ added }: { added: readonly Added[] }) {
  if (!added.length) return null;
  return <section aria-labelledby="added-title" className={styles.added}><h2 id="added-title">Added just now</h2>
    <ul className={frame.card}>{added.map(item => <li key={`${item.reference}/${item.line}`}>
      <strong>{happened[item.kind] ?? "Record"}: {item.quantity} {item.unit} of {item.code}</strong>
      <span className={frame.line}>{item.reference}, line {item.line}. {day(item.date)}</span>
    </li>)}</ul></section>;
}

export function RecordForm({ lines, busy, onSubmit, onClose }: { lines: readonly Line[]; busy: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; onClose: () => void }) {
  const [work, setWork] = useState("");
  const line = lines.length && work !== other && work !== "" ? lines[Number(work)] : undefined;
  const typed = !lines.length || work === other;
  const box = (name: string, label: string, length = 200) => <label>{label}<input name={name} required maxLength={length} inputMode={name === "quantity" ? "decimal" : "text"}/></label>;
  return <form onSubmit={onSubmit} className={`${frame.card} ${styles.form}`} aria-labelledby="stores-title">
    <h2 id="stores-title">Add a stores record</h2>
    <fieldset disabled={busy}><legend className={styles.hidden}>Stores record</legend>
      <label>What happened<select name="kind"><option value="issue">Sent to the job</option><option value="return">Brought back</option><option value="correction">Put a record right</option></select></label>
      {lines.length > 0 && <label>Which work?<select value={work} required onChange={event => setWork(event.target.value)}>
        <option value="">Choose the work</option>
        {lines.map((item, index) => <option key={index} value={String(index)}>{item.code}{item.quantity ? `, ${plain(item.quantity)} ${item.unit} on the order` : `, in ${item.unit}, on more than one line`}</option>)}
        <option value={other}>Something not on the order</option>
      </select></label>}
      {!lines.length && <p className={styles.quiet}>Copy the work code and unit exactly from the order.</p>}
      {typed && box("workIdentity", "Work code")}
      {line && <input type="hidden" name="workIdentity" value={line.code}/>}
      <div className={styles.pair}>
        {box("quantity", "How many", 25)}
        {typed ? box("unit", "Unit, as on the order") : <label>Unit<input name="unit" readOnly required value={line?.unit ?? ""}/></label>}
      </div>
      <div className={styles.pair}>{box("sourceId", "Stores' own reference")}{box("eventId", "Line on the stores note")}</div>
      <label>Date<input name="date" type="date" min="1970-01-01" required/></label>
      <div className={styles.actions}><button type="submit" className={`${frame.button} ${styles.main}`}>{busy ? "Saving…" : "Save the record"}</button>
        <button type="button" className={`${frame.quiet} ${styles.other}`} onClick={onClose}>Not now</button></div>
    </fieldset>
  </form>;
}

export function Materials({ jobId }: { jobId: string }) {
  const post = useStoresSend(jobId);
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [answer, setAnswer] = useState<Answer | null>(null);
  const [order, setOrder] = useState<Order | null>(null), [added, setAdded] = useState<Added[]>([]);
  const [checked, setChecked] = useState(false);
  useEffect(() => { void loadOrder(jobId).then(setOrder); }, [jobId]);
  async function send(action: "materials" | "evaluate", values: Record<string, string>, record?: Added) {
    setBusy(true); setAnswer(null);
    const { ok, result } = await post(action, values);
    setAnswer(answerFor(action, ok, result)); setBusy(false);
    if (ok && action === "evaluate") setChecked(true);
    if (ok && record) {
      setOpen(false); setChecked(false);
      setAdded(list => [...list.filter(item => item.reference !== record.reference || item.line !== record.line), record]);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), values = storesFields(form);
    if (!values) { setAnswer({ kind: "problem", words: "Choose a date from 1970 onwards." }); return; }
    void send("materials", values, { kind: values.kind!, quantity: values.quantity!, unit: values.unit!, code: values.workIdentity!, reference: values.sourceId!, line: values.eventId!, date: String(form.get("date")) });
  }
  // The teal button follows the work: add first, then check, and neither once a check has answered.
  const lead = checked ? null : added.length ? "check" : "add";
  const look = (which: "add" | "check") => lead === which ? `${frame.button} ${styles.main}` : `${frame.quiet} ${styles.other}`;
  return <div className={styles.page}>
    <p className={styles.backRow}>{order?.id
      ? <Link className={styles.back} href={`/contractor/work-orders/${order.id}`} prefetch={false}>‹ {order.reference}</Link>
      : <Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ This job</Link>}</p>
    <h1 className={frame.heading}>Did stores send more than the order?</h1>
    <p className={frame.under}>Add what stores recorded, then check it.</p>
    <p className={styles.earlier}>Records added earlier aren&apos;t listed here yet.</p>
    {answer && <AnswerCard answer={answer} jobId={jobId}/>}
    <AddedList added={added}/>
    {open ? <RecordForm lines={order?.lines ?? []} busy={busy} onSubmit={submit} onClose={() => setOpen(false)}/>
      : <div className={styles.actions}>
        <button type="button" className={look("add")} disabled={busy} onClick={() => { setOpen(true); setAnswer(null); }}>Add a stores record</button>
        <button type="button" className={look("check")} disabled={busy} onClick={() => void send("evaluate", {})}>Check against the order</button>
      </div>}
  </div>;
}
