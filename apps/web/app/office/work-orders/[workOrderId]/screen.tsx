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
const lineWords = (line: Line, names: Descriptions) => names[line.scopeItemId] ?? `Work code ${line.sorCode}`;
const amount = (line: Line) => `${line.quantity} ${line.unit}, rate ${pounds(line.ratePence)}`;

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
    const count = (n: number, words: string) => n ? `${n} ${n === 1 ? "line" : "lines"} ${words}` : null;
    const parts = revision.revision === 1 ? [count(revision.diff.added.length, "on the first order")]
      : [revision.diff.fields.length ? `changed ${revision.diff.fields.map(field => fields[field] ?? field).join(", ")}` : null,
        count(revision.diff.added.length, "added"), count(revision.diff.removed.length, "cancelled"), count(revision.diff.changed.length, "changed")];
    return { revision: revision.revision, words: parts.filter(Boolean).join(", ") || "Nothing on the lines changed" };
  });
}

/** The screens that belong to one job. No counts: none is read here, so none is claimed. */
const checks = (jobId: string) => [
  { title: "Possible extras", line: "Work that may be extra", href: `/contractor/jobs/${jobId}/possible-extras` },
  { title: "Materials", line: "What moved to and from this job", href: `/contractor/jobs/${jobId}/materials-issues` },
  { title: "Order against the rules", line: "Check the evidence for one approval", href: `/contractor/jobs/${jobId}/bundle-check` },
  { title: "Office notes that match", line: "Notes that look like a possible extra", href: `/contractor/jobs/${jobId}/office-signals` },
  { title: "Site photos", line: "What each photo shows", href: `/contractor/jobs/${jobId}/completion-observations` },
];

const Row = ({ href, title, line }: { href: string; title: string; line: string }) => <li>
  <Link className={office.row} href={href} prefetch={false}><span><strong>{title}</strong><span className={office.line}>{line}</span></span><span className={office.chevron} aria-hidden="true">›</span></Link>
</li>;

export function WorkOrderView({ view, client, names }: { view: View; client: string | null; names: Descriptions }) {
  const latest = [...view.revisions].sort((a, b) => a.revision - b.revision).at(-1)!, cancelled = latest.status === "cancelled";
  return <>
    <h1 className={`${office.heading} ${styles.lead}`}>Order <span className={styles.reference}>{view.reference}</span>{cancelled ? " is cancelled." : "."}</h1>
    {client && <p className={office.under}>For {client}</p>}
    <div className={styles.columns}>
      <div>
        <ul className={office.card} aria-label="Order lines">{lineRows(view, names).map(row => <li key={row.id} className={`${styles.line} ${row.gone || cancelled ? styles.gone : ""}`}>
          <span><strong>{row.title}</strong><span>{row.detail}</span>{row.note && <span className={styles.note}>{row.note}</span>}</span><span className={styles.money}>{row.total}</span>
        </li>)}</ul>
        <h2 className={styles.section}>Checks on this job</h2>
        <ul className={office.card}>{checks(view.jobId).map(check => <Row key={check.href} {...check}/>)}</ul>
        <p className={styles.quiet}>Residents&apos; contact details are kept separately and aren&apos;t shown here.</p>
      </div>
      <div>
        <dl className={`${office.card} ${styles.facts}`}>
          <div><dt>Total before VAT</dt><dd data-testid="office-order-total">{pounds(latest.netTotalPence)}</dd></div>
          <div><dt>Version</dt><dd>{view.currentRevision}</dd></div>
          <div><dt>Issued</dt><dd>{day(latest.issuedOn)}</dd></div>
          {latest.dueOn && <div><dt>Due</dt><dd>{day(latest.dueOn)}</dd></div>}
          <div><dt>Priority</dt><dd>{latest.priority}</dd></div>
          <div><dt>Team</dt><dd>{latest.team ? `${latest.team.name}, ${latest.operativeCount} ${latest.operativeCount === 1 ? "person" : "people"}` : "No team named"}</dd></div>
          <div><dt>Job</dt><dd>{view.jobStatus === "live" ? "Live" : view.jobStatus.replace(/_/gu, " ")}</dd></div>
        </dl>
        <h2 className={styles.section}>What changed</h2>
        <ul className={`${office.card} ${styles.changes}`}>{changes(view).map(change => <li key={change.revision}><strong>Version {change.revision}</strong> {change.words}</li>)}</ul>
        <ul className={office.card}>
          <Row href={`/contractor/jobs/${view.jobId}/billing`} title="Billing" line="What has been billed against this job"/>
          <Row href={`/contractor/jobs/${view.jobId}/possible-extras`} title="Finish this job" line="On the possible extras screen, for those allowed to"/>
        </ul>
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
