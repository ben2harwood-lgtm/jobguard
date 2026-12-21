"use client";

import Link from "next/link";
import { useState } from "react";
import { useJobs, type Workspace } from "../../(designed)/designed-ui";
import { featureMenu } from "../../(designed)/more/feature-menu";
import { Frame, Rows, type Open } from "./frame";
import styles from "./frame.module.css";

// DB-C1 placeholders. Each one opens today's screen, so nothing is out of reach while the new screens are built.

export function NextToday() {
  return <Frame active="today" heading="Today">{() => <Rows label="Today" rows={[
    { title: "Today’s screen", text: "The new one is coming in the next piece.", href: "/today" },
    { title: "See everything waiting", text: "The list of things to check.", href: "/check" },
  ]}/>}</Frame>;
}

export function NextJobs() {
  return <Frame active="jobs" heading="Your jobs">{() => <Rows label="Jobs" rows={[
    { title: "All your jobs", text: "The new list is coming.", href: "/jobs" },
  ]}/>}</Frame>;
}

export function NextMoney() {
  return <Frame active="money" heading="Money">{() => <Rows label="Money" rows={[
    { title: "Money across your jobs", text: "The new screen is coming.", href: "/money" },
  ]}/>}</Frame>;
}

/** Until DB-C7: every feature in today's list, so nothing is unreachable from the new frame. */
function Firm({ workspace, open }: { workspace: Workspace; open: Open }) {
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const [chosen, setChosen] = useState<string | null>(null);
  const job = jobs?.find(item => item.id === chosen) ?? jobs?.[0] ?? null;
  return <>
    <Rows label="Your messages" rows={[{ title: "Messages", text: "What you have sent.", press: open.messages }]}/>
    {jobs && jobs.length > 0
      ? <label className={styles.job}>Which job?
        <span className={styles.picker}><select value={job?.id ?? ""} onChange={event => setChosen(event.currentTarget.value)}>
          {jobs.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg></span></label>
      : <p className={styles.words}>{failed ? "Your jobs did not load, so job features can’t open a job yet." : jobs ? "Job features open a job once you have one." : "Loading your jobs…"}</p>}
    {featureMenu(job?.id ?? null).map(({ stage, title, items }) => <section key={stage} aria-label={title}>
      <h2 className={styles.section}>{title}</h2>
      <Rows label={title} rows={items.map(item => ({ title: item.label, text: item.help, ...(item.href ? { href: item.href } : {}) }))}/>
    </section>)}
    <h2 className={styles.section}>This app</h2>
    <Rows label="Switch firm" rows={[{ title: "Switch firm", text: "Choose which of your firms you’re working in.", press: open.settings }]}/>
  </>;
}

export function NextFirm() {
  return <Frame heading="Your firm" back={{ href: "/next/today", label: "Today" }}>{(workspace, open) => <Firm workspace={workspace} open={open}/>}</Frame>;
}
