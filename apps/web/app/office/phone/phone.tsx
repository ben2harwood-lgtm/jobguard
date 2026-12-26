"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useState, type ReactNode } from "react";
import { extraState, jobLine, readExtras, readJobs, today, type Loaded, type PhoneExtra, type PhoneJob } from "./model";
import styles from "./phone.module.css";

export function PhoneShell({ tab, action, children }: { tab: "Home" | "My extras"; action?: boolean; children: ReactNode }) {
  return <div className={styles.phone}>
    <p className={styles.product}>Complete Works Enterprise</p>
    <nav aria-label="Phone" className={styles.tabs}>
      <Link href="/office/phone" prefetch={false} aria-current={tab === "Home" ? "page" : undefined}>Home</Link>
      <Link href="/office/phone/extras" prefetch={false} aria-current={tab === "My extras" ? "page" : undefined}>My extras</Link>
    </nav>
    <main className={styles.main}>{children}</main>
    {action && <div className={styles.foot}><Link className={styles.button} href="/site/extra" prefetch={false}>Log an extra</Link></div>}
  </div>;
}

function NotReady({ kind, retry }: { kind: "loading" | "signedOut" | "refused" | "failed"; retry: () => void }) {
  if (kind === "loading") return <p role="status">Getting your work…</p>;
  if (kind === "signedOut") return <>
    <h1>You&apos;re signed out.</h1>
    <p>Sign in to carry on.</p>
    <p><Link className={styles.button} href="/sign-in/operative" prefetch={false}>Sign in</Link></p>
  </>;
  if (kind === "refused") return <>
    <h1>You don&apos;t have access to this.</h1>
    <p>Your office admin can change that.</p>
  </>;
  return <>
    <h1>That didn&apos;t load.</h1>
    <p><button type="button" className={styles.button} onClick={retry}>Try again</button></p>
  </>;
}

export function HomeView({ state, date, retry }: { state: Loaded<PhoneJob>; date: string; retry: () => void }) {
  return <PhoneShell tab="Home" action={state.kind === "failed" || (state.kind === "ready" && state.items.length > 0)}>
    {state.kind !== "ready" ? <NotReady kind={state.kind} retry={retry}/> : <>
      <p className={styles.date}>{date}</p>
      <h1>{state.items.length === 0 ? "No jobs for you yet." : "Your jobs"}</h1>
      <ul className={styles.cards}>{state.items.map(job => <li key={job.jobId}>
        <strong>{job.reference}</strong>
        <span>{jobLine(job)}</span>
      </li>)}</ul>
      {state.truncated && <p>Only your first 200 jobs are shown.</p>}
    </>}
  </PhoneShell>;
}

export function ExtrasView({ state, retry }: { state: Loaded<PhoneExtra>; retry: () => void }) {
  return <PhoneShell tab="My extras">
    {state.kind !== "ready" ? <NotReady kind={state.kind} retry={retry}/> : <>
      <h1>My extras</h1>
      {state.items.length === 0 ? <p>Nothing logged yet.</p> : <ul className={styles.cards}>{state.items.map(extra => {
        const { words, tone } = extraState(extra);
        return <li key={extra.extraId}>
          <strong>{extra.orderReference}</strong>
          <span>{extra.description}</span>
          <em className={styles[tone]}>{words}</em>
        </li>;
      })}</ul>}
      {state.truncated && <p>Only your latest 100 extras are shown.</p>}
    </>}
  </PhoneShell>;
}

function useRead<T>(read: () => Promise<Loaded<T>>): [Loaded<T>, () => void] {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" });
  const load = useCallback(() => { setState({ kind: "loading" }); void read().then(setState); }, [read]);
  useEffect(load, [load]);
  return [state, load];
}

const jobsRead = () => readJobs();
const extrasRead = () => readExtras();

export function PhoneHome() {
  const [state, retry] = useRead(jobsRead);
  return <HomeView state={state} date={today(new Date())} retry={retry}/>;
}

export function PhoneExtras() {
  const [state, retry] = useRead(extrasRead);
  return <ExtrasView state={state} retry={retry}/>;
}
