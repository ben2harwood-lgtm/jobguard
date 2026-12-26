"use client";
import Link from "next/link";
import React, { useCallback, useState } from "react";
import { pounds } from "../../../lib/pounds";
import { NotLoaded, useLoaded, type Loaded } from "../../inbox";
import { story, type ClaimRecord } from "./story";
import frame from "../../office.module.css";
import shared from "../../inbox.module.css";
import styles from "./record.module.css";

const address = (job: string, extra: string) => `/api/contractor/jobs/${encodeURIComponent(job)}/site-extras/${encodeURIComponent(extra)}`;
const when = (at: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(at));
const eventWords: Record<string, string> = { order_revision: "Order revision", raised: "Extra logged", event: "Change to the extra", priced: "Priced", request_opened: "Sent for approval",
  step_approved: "Approval step", outcome: "Outcome", client_link_issued: "Client link prepared", client_link_closed: "Client link closed", escalated: "Passed to the backup",
  duplicate_link: "Duplicate link", exported: "Sent to billing", billing_fact: "Billing update", fee_contribution: "Fee record", entitlement_decided: "Check decision" };

export async function loadRecord(job: string, extra: string, read: typeof fetch = fetch): Promise<Loaded<ClaimRecord>> {
  try {
    const response = await read(`${address(job, extra)}/claim-record`, { cache: "no-store" });
    if (response.status === 401) return { status: "signedOut" };
    // Another company's extra, one outside this person's jobs, and an unknown one all read the same.
    if (response.status === 403 || response.status === 404) return { status: "refused" };
    if (!response.ok) return { status: "failed" };
    return { status: "ready", data: await response.json() as ClaimRecord };
  } catch { return { status: "failed" }; }
}

export function RecordView({ loaded, exporting, exportFailed, onExport, onRetry }: {
  loaded: Loaded<ClaimRecord> | null; exporting: boolean; exportFailed: boolean; onExport: () => void; onRetry: () => void;
}) {
  const back = <p><Link className={styles.back} href="/office/extras" prefetch={false}>‹ Extras</Link></p>;
  if (loaded?.status !== "ready") return <>{back}<NotLoaded loaded={loaded} onRetry={onRetry}/></>;
  const record = loaded.data, steps = story(record, pounds), price = record.pricing.at(-1)?.netPence ?? null;
  const open = !steps.some(step => step.mark === "stopped") && steps.at(-1)!.mark !== "done";
  return <>
    {back}
    <div className={styles.head}>
      <div>
        <h1 className={frame.heading}>{record.order.currentRevision.reference}</h1>
        <p className={frame.under}>{record.origin.description}{price !== null && ` · ${pounds(price)}`}</p>
      </div>
      <button type="button" className={`${frame.quiet} ${styles.export}`} disabled={exporting} onClick={onExport}>{exporting ? "Preparing…" : "Export the record"}</button>
    </div>
    {exportFailed && <p className={shared.warning} role="alert">The record didn&apos;t export. Try again.</p>}
    <ol className={styles.story}>{steps.map(step => <li key={step.stage} data-mark={step.mark}>
      <span className={styles.mark} aria-hidden="true">{step.mark === "done" ? "✓" : ""}</span>
      <div>
        <h2>{step.stage}<span className={styles.hidden}>{{ done: ", done", now: ", now", next: ", still to come", stopped: ", stopped here" }[step.mark]}</span></h2>
        {step.at && <p className={styles.when}>{when(step.at)}</p>}
        <p>{step.text}</p>
      </div>
    </li>)}</ol>
    {open && <p><Link className={frame.button} href={`/approvals/extras#extra-${record.extraId}`} prefetch={false}>Open in price and approve</Link></p>}
    <details className={styles.all}>
      <summary>Everything recorded</summary>
      <h2>What happened, in order</h2>
      <ul>{record.history.map((entry, i) => <li key={i}>{when(entry.at)}: {eventWords[entry.kind] ?? entry.kind}</li>)}</ul>
      <h2>On the order</h2>
      <ul>{record.order.currentRevision.lines.map((line, i) => <li key={i}>{line.rateCode} × {line.quantity} {line.unit}</li>)}</ul>
      <h2>The full record</h2>
      <pre tabIndex={0} aria-label="The full record">{JSON.stringify(record, null, 2)}</pre>
    </details>
  </>;
}

export function ExtraRecord({ job, extra }: { job: string; extra: string }) {
  const load = useCallback(() => loadRecord(job, extra), [job, extra]);
  const { loaded, retry } = useLoaded(load);
  const [exporting, setExporting] = useState(false), [exportFailed, setExportFailed] = useState(false);
  async function download() {
    setExporting(true); setExportFailed(false);
    try {
      const response = await fetch(`${address(job, extra)}/claim-export`, { method: "POST" });
      if (!response.ok) throw new Error("refused");
      const url = URL.createObjectURL(await response.blob()), link = document.createElement("a");
      link.href = url; link.download = `claim-${extra}.json`; link.click(); URL.revokeObjectURL(url);
    } catch { setExportFailed(true); } finally { setExporting(false); }
  }
  return <RecordView loaded={loaded} exporting={exporting} exportFailed={exportFailed} onExport={() => void download()} onRetry={retry}/>;
}
