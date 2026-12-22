"use client";
import Link from "next/link";
import React, { useCallback, useState } from "react";
import { exactPounds } from "../../ui/contractor-billing";
import { NotLoaded, useLoaded, type Loaded } from "../inbox";
import { loadExtras, type ExtrasData } from "./load";
import { inStage, nextStep, oldestFirst, stageCounts, stages, type Stage } from "./model";
import frame from "../office.module.css";
import shared from "../inbox.module.css";
import styles from "./extras.module.css";

export function ExtrasView({ loaded, q, finished, stage, onStage, onFinished, onRetry }: {
  loaded: Loaded<ExtrasData> | null; q: string; finished: boolean; stage: Stage | null;
  onStage: (stage: Stage | null) => void; onFinished: (finished: boolean) => void; onRetry: () => void;
}) {
  if (loaded?.status !== "ready") return <NotLoaded loaded={loaded} onRetry={onRetry}/>;
  const { rows, unreadable, truncated } = loaded.data;
  const listed = q || finished;
  const counts = stageCounts(rows);
  const shown = oldestFirst(!listed && stage ? rows.filter(row => inStage(row, stage)) : rows);
  const line = q ? `Open and finished extras for “${q}”.` : finished ? "Finished extras." : !stage ? "All open extras, oldest first."
    : stage === "Bill" ? `${shown.length === 1 ? "1 extra" : `${shown.length} extras`} approved and not billed.` : `Waiting at ${stage}, oldest first.`;
  return <>
    <h1 className={frame.heading}>Extras</h1>
    {!listed && <div className={styles.stages} role="group" aria-label="Stages">
      {stages.map(name => <button key={name} type="button" className={styles.stage} aria-pressed={stage === name} onClick={() => onStage(stage === name ? null : name)}>
        <strong>{name}</strong><span>{counts[name]} waiting</span>
      </button>)}
    </div>}
    <p className={frame.under}>{line}</p>
    {unreadable > 0 && <p className={shared.warning}>{unreadable === 1 ? "1 extra couldn't be shown." : `${unreadable} extras couldn't be shown.`}</p>}
    {truncated && <p className={shared.warning}>Showing the first {rows.length}. Search a work order to find others.</p>}
    {shown.length === 0
      ? <p>{q ? "Nothing matches. Try a work order number." : finished ? "No finished extras." : stage ? "Nothing at this stage." : "No open extras."}</p>
      : <ul className={`${frame.card} ${styles.rows}`}>{shown.map(row => <li key={`${row.jobId}/${row.extraId}`}>
        <Link className={frame.row} href={`/office/extras/${row.extraId}?job=${row.jobId}`} prefetch={false}>
          <span><strong>{row.orderReference}</strong><span className={frame.line}>{row.description}</span></span>
          <span className={styles.next}>{nextStep(row)}
            {row.open !== false && row.balance ? <span className={shared.side}>{exactPounds(row.balance)} to be paid</span> : null}</span>
        </Link>
      </li>)}</ul>}
    <p className={styles.after}>
      {q ? <Link className={frame.quiet} href="/office/extras" prefetch={false}>Clear the search</Link>
        : <button type="button" className={shared.retry} onClick={() => onFinished(!finished)}>{finished ? "Show open extras" : "Show finished extras"}</button>}
      <Link className={shared.retry} href="/approvals/extras" prefetch={false}>Price, check and approve</Link>
      <Link className={shared.retry} href="/contractor/work-orders" prefetch={false}>Work orders</Link>
    </p>
  </>;
}

export function ExtrasList({ q, initialStage = null }: { q: string; initialStage?: Stage | null }) {
  const [stage, setStage] = useState<Stage | null>(initialStage), [finished, setFinished] = useState(false);
  const load = useCallback(() => loadExtras({ q, finished }), [q, finished]);
  const { loaded, retry } = useLoaded(load);
  return <ExtrasView loaded={loaded} q={q} finished={finished} stage={stage} onStage={setStage} onFinished={setFinished} onRetry={retry}/>;
}
