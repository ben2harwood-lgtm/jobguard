"use client";
import React, { useCallback, useEffect, useState } from "react";
import { connectorExceptionFailureV1 } from "@jobguard/core";
import Link from "next/link";
import { exactPounds } from "../ui/contractor-billing";
import { financeExceptionsV2, financeListV1, financeWork, type FinanceExceptions, type FinanceList, type FinanceWork, type JobRow, type Money } from "./finance-work";
import styles from "./office.module.css";

const extras = (count: number) => `${count} ${count === 1 ? "extra" : "extras"}`;
/** ", £120.00" or ", at least £120.00": nothing at all when no amount is known. */
const worth = ({ total, missing }: Money) => total === null ? "" : `${missing ? "at least " : ""}${exactPounds({ numerator: String(total.numerator), denominator: String(total.denominator) })}`;

export function rowWords(row: JobRow): { title: string; line: string } {
  const amount = worth(row.money), one = row.count === 1;
  if (row.kind === "bill") return { title: "Send approved extras to billing", line: `${one ? "One approved extra" : `${row.count} approved extras`}${amount && `, ${amount}`}.` };
  if (row.kind === "invoice") return { title: "Invoice extras already sent to billing", line: `${extras(row.count)}${amount && `, ${amount}`}, in a billing file but not on an invoice yet.` };
  return { title: "Match payments that came in", line: `${row.count} billed ${one ? "extra" : "extras"}${amount && ` worth ${amount}`} ${one ? "is" : "are"} waiting for a payment.` };
}

function Row({ row, main }: { row: JobRow; main: boolean }) {
  const [open, setOpen] = useState(false), words = rowWords(row), listId = `finance-${row.kind}`;
  return <li>
    <div className={styles.todo}>
      <span className={styles.ring} aria-hidden="true"/>
      <span className={styles.todoWords}><strong>{words.title}</strong><span className={styles.line}>{words.line}</span>
        {row.money.missing > 0 && <span className={styles.line}>The amount for {extras(row.money.missing)} isn’t known.</span>}</span>
      <button type="button" className={main ? styles.button : styles.quiet} aria-expanded={open} aria-controls={listId}
        aria-label={`Choose a job: ${words.title}`} onClick={() => setOpen(!open)}>Choose a job</button>
    </div>
    {open && <ul id={listId} className={styles.jobs} aria-label={`Jobs: ${words.title}`}>
      {row.jobs.map(job => <li key={job.jobId}><Link className={styles.row} href={`/contractor/jobs/${job.jobId}/billing`} prefetch={false}>
        <span><strong>{job.reference}</strong><span className={styles.line}>{extras(job.count)}, {worth(job.money) || "amount not known"}</span></span>
        <span className={styles.chevron} aria-hidden="true">›</span>
      </Link></li>)}
    </ul>}
  </li>;
}

export function FinanceHomeView({ work, again }: { work: FinanceWork; again: () => void }) {
  const count = work.rows.length + (work.exceptions ? 1 : 0);
  if (!count && work.complete) return <>
    <h1 className={styles.heading}>Nothing is waiting on you.</h1>
    <p className={styles.under}>New extras show up here as soon as they need you.</p>
    <p><Link className={styles.quiet} href="/office/extras" prefetch={false}>See all extras</Link></p>
  </>;
  return <>
    <h1 className={styles.heading}>{count === 0 ? "We couldn’t check everything." : count === 1 ? "One thing to finish." : `${count} things to finish.`}</h1>
    {count > 0 && <p className={styles.under}>Start at the top.</p>}
    {!work.complete && <p className={styles.note} role="status">Some of your work couldn’t be loaded, so there may be more. <button type="button" className={styles.textButton} onClick={again}>Try again</button></p>}
    {count > 0 && <ul className={styles.card}>
      {work.rows.map((row, index) => <Row key={row.kind} row={row} main={index === 0}/>)}
      {work.exceptions > 0 && <li><div className={styles.todo}>
        <span className={styles.ring} aria-hidden="true"/>
        <span className={styles.todoWords}><strong>Sort {work.exceptions} {work.exceptions === 1 ? "record" : "records"} that didn’t come through</strong>
          <span className={styles.line}>Each one says why.</span></span>
        <Link className={work.rows.length ? styles.quiet : styles.button} href="/contractor/connector-exceptions" prefetch={false}>See why</Link>
      </div></li>}
    </ul>}
  </>;
}

/** Only the connector's versioned refusal can hide the exceptions list. */
export async function readFinance(read: typeof fetch = fetch): Promise<[FinanceList | null, FinanceExceptions | "hidden" | null]> {
  const getList = async () => {
    const response = await read("/api/contractor/extra-work-list", { cache: "no-store" });
    return response.ok ? financeListV1.safeParse(await response.json()).data ?? null : null;
  };
  const getExceptions = async () => {
    const response = await read("/api/contractor/connector-exceptions", { cache: "no-store" });
    if (response.status === 404) {
      const failure = connectorExceptionFailureV1.safeParse(await response.json()).data;
      return failure?.code === "NOT_FOUND" && !failure.recoverable ? "hidden" as const : null;
    }
    return response.ok ? financeExceptionsV2.safeParse(await response.json()).data ?? null : null;
  };
  return Promise.all([getList().catch(() => null), getExceptions().catch(() => null)]);
}

export function FinanceHome() {
  const [answer, setAnswer] = useState<Awaited<ReturnType<typeof readFinance>> | null>(null);
  const load = useCallback(async () => { setAnswer(null); setAnswer(await readFinance()); }, []);
  useEffect(() => { void load(); }, [load]);
  if (answer === null) return <>
    <h1 className={styles.heading} role="status">Getting your work…</h1>
    <div className={`${styles.card} ${styles.bars}`} aria-hidden="true"><span/><span/><span/></div>
  </>;
  if (answer[0] === null && (answer[1] === null || answer[1] === "hidden")) return <>
    <h1 className={styles.heading}>Your work didn’t load.</h1>
    <p className={styles.under}>Nothing has changed or been lost.</p>
    <p><button type="button" className={styles.button} onClick={() => void load()}>Try again</button></p>
  </>;
  return <FinanceHomeView work={financeWork(...answer)} again={() => void load()}/>;
}
