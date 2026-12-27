"use client";
import Link from "next/link";
import React, { useEffect, useRef, useState, type FormEvent } from "react";
import { observationBody, sendObservation } from "../../../../contractor/jobs/[id]/completion-observations/completion-observations";
import frame from "../../../office.module.css";
import styles from "./screen.module.css";
import { loadOrder, type Order } from "./job";

export type Evidence = Parameters<typeof observationBody>[0];
export type Pick = { start: number; end: number; quote: string };
type Sent = Awaited<ReturnType<typeof sendObservation>>;

/** The words chosen with a mouse or finger, without the spaces at either end. Positions are never typed. */
export function picked(text: string, start: number, end: number): Pick | null {
  while (start < end && /\s/u.test(text[start]!)) start++;
  while (end > start && /\s/u.test(text[end - 1]!)) end--;
  return end > start ? { start, end, quote: text.slice(start, end) } : null;
}

export function words(sent: Sent) {
  if (sent.saved) return "Saved.";
  if (sent.uncertain) return "We couldn't tell if that saved. Save again: it won't be recorded twice.";
  if (sent.message.includes("account")) return "You can't record this on this job.";
  if (sent.message.startsWith("Sign in")) return "Sign in to your practice company again.";
  if (sent.message.includes("not open")) return "This job is closed, so nothing can be added.";
  if (sent.message.includes("practice mode")) return "This only works in practice for now.";
  return "That wasn't accepted. Check the words or tag you picked.";
}

const when = (at: string | null) => at
  ? new Date(at).toLocaleString("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })
  : "time not recorded";
/** Numbered within its kind, so two taken at the same minute can still be told apart. */
export const nameOf = (items: readonly Evidence[], item: Evidence) => {
  const same = items.filter(other => other.mediaKind === item.mediaKind);
  return `${item.mediaKind === "completion_photo" ? "Photo" : "Note"} ${same.indexOf(item) + 1}, ${when(item.capturedAt)}`;
};

export function Completion({ jobId }: { jobId: string }) {
  const [items, setItems] = useState<Evidence[] | null | undefined>(), [order, setOrder] = useState<Order | null>(null);
  const [chosen, setChosen] = useState(""), [tag, setTag] = useState(""), [work, setWork] = useState(""), [text, setText] = useState(""), [pick, setPick] = useState<Pick | null>(null);
  const [busy, setBusy] = useState(false), [sent, setSent] = useState<Sent | null>(null), [problem, setProblem] = useState("");
  const pending = useRef<ReturnType<typeof observationBody> | null>(null), sending = useRef(false);
  const base = `/api/contractor/jobs/${encodeURIComponent(jobId)}/possible-extras`;
  useEffect(() => {
    void loadOrder(jobId).then(setOrder);
    void (async () => {
      try {
        const response = await fetch(`${base}/evidence`, { cache: "no-store" });
        const body = await response.json() as { items?: Evidence[] };
        setItems(response.ok && Array.isArray(body.items) ? body.items : null);
      } catch { setItems(null); }
    })();
  }, [base, jobId]);
  const source = items?.find(item => item.evidenceId === chosen);
  const locked = busy || !!sent?.uncertain;
  const note = source?.mediaKind === "completion_note";
  const shortName = source && items ? nameOf(items, source).split(",")[0]! : "";
  const choose = (id: string) => { setChosen(id); setTag(""); setText(""); setPick(null); setSent(null); setProblem(""); };
  async function save(event: FormEvent) {
    event.preventDefault();
    if (sending.current || !source || sent?.saved) return;
    try {
      pending.current ??= observationBody(source, { tag, work, sourceText: text, quote: pick?.quote ?? "", start: String(pick?.start ?? ""), end: String(pick?.end ?? "") }, crypto.randomUUID());
    } catch {
      setProblem(source.mediaKind === "completion_note" ? "Paste the note, select the words and pick the work." : "Press what it shows and pick the work.");
      return;
    }
    sending.current = true; setBusy(true); setProblem("");
    const result = await sendObservation(`${base}/observations`, pending.current);
    setSent(result); setBusy(false); sending.current = false;
    if (!result.uncertain) pending.current = null;
  }
  return <div className={styles.page}>
    <p className={styles.backRow}>{order
      ? <Link className={styles.back} href={`/contractor/work-orders/${order.id}`} prefetch={false}>‹ {order.reference}</Link>
      : <Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ This job</Link>}</p>
    <h1 className={frame.heading}>{items && !items.length ? "No finishing photos yet." : note ? "What does this note say?" : "What does this photo show?"}</h1>
    {!(items && !items.length) && <p className={frame.under}>This records what the {note ? "note says" : "photo shows"}. It doesn&apos;t sign the work off.</p>}
    {!sent?.saved && !note && !!items?.length && <p>The photo can&apos;t be shown here yet. Ask the site team which photo this is.</p>}
    {items === undefined && <p role="status">Getting the photos and notes…</p>}
    {items === null && <p role="alert" className={styles.problem}>You can&apos;t see the photos and notes on this job.</p>}
    {items?.length === 0 && <p>No finishing notes on this job either.</p>}
    {sent?.saved && source && <>
      <p role="status" className={styles.done}>Saved. {shortName} {note ? `says “${pick?.quote}”` : `shows ${tag}`}, for {work}.</p>
      <button type="button" className={`${frame.quiet} ${styles.other}`} onClick={() => { choose(""); setWork(""); }}>Record another</button>
      <details className={styles.recorded}><summary>Everything recorded</summary><p>{sent.message}</p></details>
    </>}
    {!sent?.saved && !!items?.length && <form onSubmit={event => void save(event)}>
      <fieldset disabled={locked} className={styles.plain}><legend className={styles.hidden}>What it shows</legend>
        <fieldset className={styles.choices}><legend>Which one?</legend>
          <div className={frame.card}>{items.map(item => <label key={item.evidenceId}><input type="radio" name="evidence" checked={chosen === item.evidenceId} onChange={() => choose(item.evidenceId)}/><span>{nameOf(items, item)}</span></label>)}</div>
        </fieldset>
        {source?.mediaKind === "completion_photo" && (source.photoTags.length
          ? <fieldset className={styles.tags}><legend>What does it show?</legend>
            {source.photoTags.map(item => <label key={item}><input type="radio" name="tag" checked={tag === item} onChange={() => setTag(item)}/><span>{item}</span></label>)}
          </fieldset>
          : <p>Nothing was tagged on this photo, so there&apos;s nothing to record from it.</p>)}
        {source?.mediaKind === "completion_note" && <>
          <label className={styles.field}>Paste the note exactly, then select the words that matter
            <textarea value={text} maxLength={100000} rows={5} onChange={event => { setText(event.target.value); setPick(null); }}
              onSelect={event => { const box = event.currentTarget, next = picked(box.value, box.selectionStart, box.selectionEnd); if (next) setPick(next); }}/></label>
          <p className={styles.quiet} aria-live="polite">{pick ? `You picked: “${pick.quote}”` : "No words picked yet."}</p>
        </>}
        {source && (order?.works.length
          ? <label className={styles.field}>Which work?<select value={work} onChange={event => setWork(event.target.value)}>
            <option value="">Choose the work</option>
            {order.works.map(item => <option key={item.code} value={item.code}>{item.code}{item.quantity ? `, ${item.quantity} ${item.unit} on the order` : ""}</option>)}
          </select></label>
          : <label className={styles.field}>Work code, copied from the order<input value={work} maxLength={200} onChange={event => setWork(event.target.value)}/></label>)}
      </fieldset>
      {problem && <p role="alert" className={styles.problem}>{problem}</p>}
      {sent && <p role="alert" className={styles.problem}>{words(sent)}</p>}
      {source && !(source.mediaKind === "completion_photo" && !source.photoTags.length) &&
        <button type="submit" className={`${frame.button} ${styles.main}`} disabled={busy}>{busy ? "Saving…" : sent?.uncertain ? "Save again" : "Save"}</button>}
    </form>}
  </div>;
}
