"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { workOrderImportResultV1, workOrderOverviewV1, type WorkOrderImportResult } from "@jobguard/core";
import frame from "../../office.module.css";
import styles from "./screen.module.css";
import { fileWords, headline, rowWords, sampleWords, unknownAnswer, whoCan } from "./words";

type Overview = ReturnType<typeof workOrderOverviewV1.parse>;
export type Read = { samples: Overview["samples"] } | { refused: string } | null;
const list = "/contractor/work-orders";
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

export function BringInView({ read, chosen, busy, problem, result, onChoose, onSend, onRetry, onAnother, heading }: {
  read: Read | undefined; chosen: string; busy: boolean; problem: string; result: WorkOrderImportResult | null;
  onChoose: (id: string) => void; onSend: () => void; onRetry: () => void; onAnother: () => void; heading?: React.Ref<HTMLHeadingElement>;
}) {
  const refused = result?.rows.filter(row => row.outcome === "rejected") ?? [];
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.back} href={list} prefetch={false}>‹ Work orders</Link></p>
    <h1 className={frame.heading} tabIndex={-1} ref={heading}>{result ? result.replayed ? "This file was already brought in." : headline(result.counts) : "Bring in a file"}</h1>
    {!result && read && "samples" in read && <p className={styles.lead}>Good rows are added straight away. Rows with a problem are listed for you to fix.</p>}
    {result && !result.replayed && refused.length > 0 && <p className={styles.lead}>These rows weren&apos;t added. Fix them in your file and bring it in again.</p>}
    {problem && <p role="alert" className={styles.problem}>{problem}</p>}
    {result ? <>
      {result.replayed && <p>Nothing new was added.</p>}
      {!result.replayed && refused.length > 0 && <ul className={`${frame.card} ${styles.rows}`}>{refused.map(row => <li key={row.rowNumber}>
        <strong>Row {row.rowNumber}{row.reference ? `, ${row.reference}` : ""}</strong>
        <span className={frame.line}>{sentence(rowWords[row.errorCode ?? ""] ?? "it was refused.")}</span>
      </li>)}</ul>}
      <p className={styles.actions}><Link className={frame.button} href={list} prefetch={false}>See work orders</Link>
        <button type="button" className={`${frame.quiet} ${styles.plain}`} onClick={onAnother}>Bring in another</button></p>
      <details className={styles.recorded}><summary>Everything recorded</summary>
        <p>File: {result.source.name}</p>
        <ul>{result.rows.map(row => <li key={row.rowNumber}>Row {row.rowNumber} · {row.reference ?? "no reference"} · {row.outcome}{row.errorCode ? ` · ${row.errorCode}` : ""}</li>)}</ul>
      </details>
    </> : <>
      {read === undefined && <p role="status">Getting the files…</p>}
      {read === null && <><p>That didn&apos;t load.</p><button type="button" className={`${frame.quiet} ${styles.plain}`} onClick={onRetry}>Try again</button></>}
      {read && "refused" in read && <p>{fileWords[read.refused] ?? whoCan}</p>}
      {read && "samples" in read && <>
        <fieldset className={`${frame.card} ${styles.files}`}><legend className={styles.legend}>Choose the file</legend>
          {read.samples.map(sample => <label key={sample.id}>
            <input type="radio" name="file" value={sample.id} checked={chosen === sample.id} onChange={() => onChoose(sample.id)}/>
            <span><strong>{sample.label}</strong><small>{sampleWords[sample.id] ?? sample.description}</small></span>
          </label>)}
          <p className={styles.own}><strong>Your own file</strong><span>Coming</span></p>
        </fieldset>
        <p className={styles.actions}><button type="button" className={`${frame.button} ${styles.send}`} disabled={busy || !chosen} onClick={onSend}>{busy ? "Bringing it in…" : "Bring it in"}</button></p>
      </>}
    </>}
  </div>;
}

export function BringIn() {
  const [read, setRead] = useState<Read>(), [chosen, setChosen] = useState(""), [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(""), [result, setResult] = useState<WorkOrderImportResult | null>(null);
  const heading = useRef<HTMLHeadingElement>(null), command = useRef<{ sample: string; id: string } | null>(null);
  const load = useCallback(async () => {
    setRead(undefined);
    try {
      const response = await fetch("/api/contractor/work-order-imports", { cache: "no-store" }), body = await response.json();
      if (!response.ok) { setRead(body.code && body.code !== "DATABASE_UNAVAILABLE" ? { refused: body.code } : null); return; }
      setRead({ samples: workOrderOverviewV1.parse(body).samples });
    } catch { setRead(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (result) heading.current?.focus(); }, [result]);
  async function send() {
    if (busy || !chosen) return;
    setBusy(true); setProblem("");
    // A lost answer is retried with the same command, so the file can't be brought in twice.
    if (command.current?.sample !== chosen) command.current = { sample: chosen, id: crypto.randomUUID() };
    try {
      const response = await fetch("/api/contractor/work-order-imports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: "work-order-import-request.v1", environment: "synthetic_demo", commandId: command.current.id, source: { kind: "generated", sample: chosen } }) });
      const body = await response.json();
      if (!response.ok) { setProblem(fileWords[body.code] ?? unknownAnswer); return; }
      setResult(workOrderImportResultV1.parse(body));
    } catch { setProblem(unknownAnswer); } finally { setBusy(false); }
  }
  return <BringInView read={read} chosen={chosen} busy={busy} problem={problem} result={result} heading={heading}
    onChoose={id => { setChosen(id); setProblem(""); }} onSend={() => void send()} onRetry={() => void load()}
    onAnother={() => { command.current = null; setResult(null); setChosen(""); }}/>;
}
