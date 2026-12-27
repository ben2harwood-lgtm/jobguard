"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useState } from "react";
import { siteOrderLinesV1, workOrderRevisionsV1 } from "@jobguard/core";
import { pounds } from "../../../lib/pounds";
import office from "../../office.module.css";
import { loadOrders } from "../../setup/checks/checks";
import styles from "./screen.module.css";

type View = ReturnType<typeof workOrderRevisionsV1.parse>;
type Revision = View["revisions"][number];
type Line = Revision["lines"][number];
export type Descriptions = Readonly<Record<string, string>>;

export const day = (iso: string) => { const date = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso); return Number.isNaN(date.getTime()) ? iso
  : date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }); };
const fields: Record<string, string> = { status: "status", issuedOn: "issue date", dueOn: "due date", priority: "priority", teamId: "team", assignedMembershipIds: "who is on it" };
const lineWords = (line: Line, names: Descriptions) => names[line.scopeItemId] ?? line.sorCode;
/** "1 each" reads as "1"; rooms are counted as rooms; other units stay as saved. */
export const counted = (quantity: string, unit: string) => unit === "each" ? quantity : unit === "room" && Number(quantity) !== 1 ? `${quantity} rooms` : `${quantity} ${unit}`;
const amount = (line: Line) => `${counted(line.quantity, line.unit)}, rate ${pounds(line.ratePence)}`;
/** The database prices every line as quantity x rate x (1 + the agreement's adjustment), so a gap of more than a
 * rounding penny can only be that adjustment. Its figure is not in this read, so none is shown. */
export const adjusted = (lines: readonly Line[]) => lines.some(line => Math.abs(line.netPence - Number(line.quantity) * line.ratePence) > 1);

const detailWords = (line: Line, names: Descriptions) => names[line.scopeItemId] ? `${amount(line)} · ${line.sorCode}` : amount(line);

/** Lines as they stand, with what changed since the version before and what was taken off (design brief 17). */
export function lineRows(view: View, names: Descriptions) {
  const ordered = [...view.revisions].sort((a, b) => a.revision - b.revision), latest = ordered.at(-1)!;
  const current = latest.lines.map(line => {
    let note: string | null = null;
    for (let index = 1; index < ordered.length; index++) {
      const revision = ordered[index]!, before = ordered[index - 1]!.lines.find(each => each.scopeItemId === line.scopeItemId);
      if (revision.diff.added.includes(line.scopeItemId)) note = `Added in version ${revision.revision}`;
      else if (revision.diff.changed.includes(line.scopeItemId))
        note = `Changed in version ${revision.revision}${before ? `. Was ${amount(before)}` : ""}`;
    }
    return { id: line.scopeItemId, title: lineWords(line, names), detail: detailWords(line, names), total: pounds(line.netPence), note, gone: false };
  });
  const gone = ordered.flatMap((revision, index) => revision.diff.removed.flatMap(id => {
    const line = ordered[index - 1]?.lines.find(each => each.scopeItemId === id);
    return line && !latest.lines.some(each => each.scopeItemId === id)
      ? [{ id, title: lineWords(line, names), detail: detailWords(line, names), total: pounds(line.netPence), note: `Cancelled in version ${revision.revision}`, gone: true }] : [];
  }));
  return [...current, ...gone];
}

export function changes(view: View) {
  return [...view.revisions].sort((a, b) => b.revision - a.revision).map(revision => {
    const lines = (n: number) => `${n === 1 ? "one line" : `${n} lines`}`;
    const count = (n: number, words: string) => n ? `${lines(n)} ${words}` : null;
    const cancelled = revision.status === "cancelled" && revision.diff.fields.includes("status");
    const parts = revision.revision === 1 ? [`the first order, ${revision.diff.added.length === 1 ? "1 line" : `${revision.diff.added.length} lines`}`]
      : [cancelled ? "cancelled the order" : null,
        ...revision.diff.fields.filter(field => !(cancelled && field === "status")).map(field => `${fields[field] ?? field} changed`),
        count(revision.diff.added.length, "added"), count(revision.diff.removed.length, "cancelled"), count(revision.diff.changed.length, "changed")];
    return { revision: revision.revision, words: `${parts.filter(Boolean).join(", ") || "nothing on the lines changed"}.` };
  });
}

/** The screens that belong to one job. No counts: none is read here, so none is claimed. */
const checks = (jobId: string) => [
  { title: "Possible extras", line: "Work that may be extra", href: `/contractor/jobs/${jobId}/possible-extras` },
  { title: "Materials", line: "What moved to and from this job", href: `/contractor/jobs/${jobId}/materials-issues` },
  { title: "Is the pack complete?", line: "What the agreement asks for", href: `/contractor/jobs/${jobId}/bundle-check` },
  { title: "Office notes that match", line: "Notes that look like a possible extra", href: `/contractor/jobs/${jobId}/office-signals` },
  { title: "Finishing photos", line: "What each photo shows", href: `/contractor/jobs/${jobId}/completion-observations` },
];

const Row = ({ href, title, line }: { href: string; title: string; line: string }) => <li>
  <Link className={office.row} href={href} prefetch={false}><span><strong>{title}</strong><span className={office.line}>{line}</span></span><span className={office.chevron} aria-hidden="true">›</span></Link>
</li>;

export function WorkOrderView({ view, client, names }: { view: View; client: string | null; names: Descriptions }) {
  const latest = [...view.revisions].sort((a, b) => a.revision - b.revision).at(-1)!, cancelled = latest.status === "cancelled";
  return <>
    <h1 className={`${office.heading} ${styles.lead}`}>Order <span className={styles.reference}>{view.reference}</span>{cancelled ? " is cancelled." : ""}</h1>
    {client && <p className={office.under}>For {client}</p>}
    <div className={styles.columns}>
      <div className={styles.side}>
        <div className={styles.first}>
        <p className={styles.label}>Work code</p>
        <ul className={office.card} aria-label="Order lines">{lineRows(view, names).map(row => <li key={row.id} className={`${styles.line} ${row.gone || cancelled ? styles.gone : ""}`}>
          <span><strong>{row.title}</strong><span>{row.detail}</span>{row.note && <span className={styles.note}>{row.note}</span>}</span><span className={styles.money}>{row.total}</span>
        </li>)}</ul>
        {adjusted(latest.lines) && <p className={styles.under}>Amounts include the agreement’s adjustment.</p>}
        </div>
        <div className={styles.third}>
        <h2 className={styles.section}>Checks on this job</h2>
        <ul className={office.card}>{checks(view.jobId).map(check => <Row key={check.href} {...check}/>)}</ul>
        <p className={styles.quiet}>Residents&apos; contact details are kept separately and aren&apos;t shown here.</p>
        </div>
      </div>
      <div className={styles.side}>
        <dl className={`${office.card} ${styles.facts} ${styles.second}`}>
          <div className={cancelled ? styles.past : undefined}><dt>{cancelled ? "Total before it was cancelled" : "Total before VAT"}</dt><dd data-testid="office-order-total">{pounds(latest.netTotalPence)}</dd></div>
          <div><dt>Version</dt><dd>{view.currentRevision}</dd></div>
          <div><dt>Issued</dt><dd>{day(latest.issuedOn)}</dd></div>
          {latest.dueOn && <div><dt>Due</dt><dd>{day(latest.dueOn)}</dd></div>}
          <div><dt>Priority</dt><dd>{latest.priority.charAt(0).toUpperCase() + latest.priority.slice(1)}</dd></div>
          <div><dt>Team</dt><dd>{latest.team ? `${latest.team.name}, ${latest.operativeCount} ${latest.operativeCount === 1 ? "person" : "people"}` : "No team named"}</dd></div>
          <div><dt>Job</dt><dd>{view.jobStatus === "live" ? cancelled ? "The job is still open" : "Live" : view.jobStatus.replace(/_/gu, " ")}</dd></div>
        </dl>
        <div className={styles.fourth}>
        <h2 className={styles.section}>What changed</h2>
        <ul className={`${office.card} ${styles.changes}`}>{changes(view).map(change => <li key={change.revision}><strong>Version {change.revision}:</strong> {change.words}</li>)}</ul>
        <ul className={office.card}>
          <Row href={`/contractor/jobs/${view.jobId}/billing`} title="Billing" line="What has been billed against this job"/>
          {cancelled ? <li className={`${office.row} ${styles.off}`}><span><strong>Finish this job</strong><span className={office.line}>This order is cancelled, so the job can’t be finished.</span></span></li>
            : <Row href={`/contractor/jobs/${view.jobId}/possible-extras`} title="Finish this job" line="Opens with possible extras. The company owner does this."/>}
        </ul>
        </div>
      </div>
    </div>
    <details className={styles.everything}><summary>Everything recorded</summary>
      <p>Job <code>{view.jobId}</code></p>
      {view.revisions.map(revision => <div key={revision.id}>
        <p>Version {revision.revision}: {revision.status}, issued {revision.issuedOn}, import row {revision.rowNumber}, batch <code>{revision.batchId}</code>, record <code>{revision.id}</code></p>
        <ul>{revision.lines.map(line => <li key={line.scopeItemId}>{line.position + 1}. {line.clientLineReference ?? "no line reference"} · {line.sorCode} · {line.quantity} {line.unit} · {pounds(line.netPence)} · <code>{line.scopeItemId}</code></li>)}</ul>
      </div>)}
    </details>
  </>;
}

export function OfficeWorkOrder({ workOrderId }: { workOrderId: string }) {
  const [view, setView] = useState<View | null>(null), [problem, setProblem] = useState<"missing" | "failed" | null>(null);
  const [client, setClient] = useState<string | null>(null), [names, setNames] = useState<Descriptions>({});
  const load = useCallback(async () => {
    setProblem(null);
    try {
      const response = await fetch(`/api/contractor/work-orders/${workOrderId}/revisions`, { cache: "no-store" }), body = await response.json();
      if (!response.ok) { setProblem(body.code === "NOT_FOUND" ? "missing" : "failed"); return; }
      const parsed = workOrderRevisionsV1.parse(body);
      setView(parsed);
      void loadOrders().then(orders => setClient(orders?.find(order => order.id === workOrderId)?.clientName ?? null));
      // Descriptions come from the site read; anyone it refuses sees work codes instead.
      try {
        const lines = await fetch(`/api/contractor/jobs/${parsed.jobId}/order-lines`, { cache: "no-store" });
        if (lines.ok) setNames(Object.fromEntries(siteOrderLinesV1.parse(await lines.json()).lines.map(line => [line.scopeItemId, line.description])));
      } catch { /* Codes stand in. */ }
    } catch { setProblem("failed"); }
  }, [workOrderId]);
  useEffect(() => { void load(); }, [load]);
  return <>
    <p className={styles.backRow}><Link className={styles.back} href="/contractor/work-orders" prefetch={false}>‹ Work orders</Link></p>
    {problem === "missing" ? <p role="alert">This order is not available to you.</p>
      : problem ? <><p role="alert">This didn’t load. Nothing has changed.</p><button type="button" className={office.quiet} onClick={() => void load()}>Try again</button></>
      : view ? <WorkOrderView view={view} client={client} names={names}/> : <p role="status">Getting the order…</p>}
  </>;
}
