"use client";

import Link from "next/link";
import { useState } from "react";
import { useJobs, type Workspace } from "../../(designed)/designed-ui";
import { featureMenu } from "../../(designed)/more/feature-menu";
import { Frame, Rows } from "./frame";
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
function Firm({ workspace, openMessages }: { workspace: Workspace; openMessages: () => void }) {
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const [chosen, setChosen] = useState<string | null>(null);
  const job = jobs?.find(item => item.id === chosen) ?? jobs?.[0] ?? null;
  return <>
    <Link href="/next/today" className={styles.back}>‹ Today</Link>
    <Rows label="Your messages and settings" rows={[
      { title: "Messages", text: "What you have sent.", press: openMessages },
      { title: "Settings and switching firm", text: "On today’s screen.", href: "/today" },
    ]}/>
    {jobs && jobs.length > 0
      ? <label className={styles.job}>Job features open
        <select value={job?.id ?? ""} onChange={event => setChosen(event.currentTarget.value)}>
          {jobs.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
      : <p className={styles.words}>{failed ? "Your jobs did not load, so job features can’t open a job yet." : jobs ? "Job features open a job once you have one." : "Loading your jobs…"}</p>}
    {featureMenu(job?.id ?? null).map(({ stage, title, items }) => <section key={stage} aria-label={title}>
      <h2 className={styles.section}>{title}</h2>
      <Rows label={title} rows={items.map(item => ({ title: item.label, text: item.help, ...(item.href ? { href: item.href } : {}) }))}/>
    </section>)}
  </>;
}

export function NextFirm() {
  return <Frame heading="Your firm">{(workspace, openMessages) => <Firm workspace={workspace} openMessages={openMessages}/>}</Frame>;
}
