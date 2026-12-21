"use client";

import Link from "next/link";
import { useAttention, useJobFacts, useJobs, type Workspace } from "../../(designed)/designed-ui";
import { Frame, Heading, JobsFailed, Loading, Rows, type Open } from "./frame";
import { firstItems, JobBoard } from "./jobs-screen";
import { jobsInOrder } from "./job-stage";
import { todayHeading, todayItems } from "./today-items";
import styles from "./frame.module.css";

// DB-C2: the new Today, with To check inside it. Same reads as today's Today and To check; nothing here changes data.

function Today({ workspace, open, planned }: { workspace: Workspace; open: Open; planned: boolean }) {
  const { jobs, failed: jobsFailed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const facts = useJobFacts(workspace.tenantId, (jobs ?? []).map(job => job.id));
  const attention = useAttention(workspace, jobs, facts, 0, jobsFailed);

  if (jobsFailed) return <JobsFailed retry={open.retry}/>;
  if (!jobs || attention.loading) return <Loading/>;
  if (jobs.length === 0) return <><Heading>Let’s do your first quote.</Heading>
    <div className={styles.card}><p className={styles.words}>Walk round, say what you see, and we’ll write it up.</p>
      <Link href="/jobs/new" className={styles.press}>Say it</Link></div></>;

  const items = todayItems(jobs, attention.items, facts, workspace.decisions);
  const done = attention.complete && !attention.failed;
  const [first, ...rest] = items;
  // The full inbox stays on /check; the link shows when it holds more than the decisions listed here.
  const more = (workspace.decisions?.counts.pending ?? 1) > items.filter(item => item.button === "Answer it").length;
  // The board is for wide screens; on a phone the jobs are on the Jobs tab. A job that did not go ahead is not on it.
  const onBoard = firstItems(items);
  const board = jobsInOrder(jobs.filter(job => job.status !== "lost"), [...onBoard.keys()]);
  return <div className={styles.today}>
    <div className={styles.column}>
      <Heading>{todayHeading(items.length, done)}</Heading>
      {first && <section className={styles.card} aria-label="First thing">
        <p className={`${styles.who} ${styles.short}`}>{first.who}</p>
        <h2 className={styles.title}>{first.title}</h2>
        <p className={styles.words}>{first.sentence}</p>
        <Link href={first.href} className={styles.press}>{first.button}</Link>
      </section>}
      {rest.length > 0 && <Rows label="Also needs you" rows={rest.map(item => ({ id: item.key, title: item.title, text: item.line, short: true, href: item.href }))}/>}
      {!done && <div className={styles.card}><p className={styles.words} role="status">Some jobs couldn’t be checked, so {items.length ? "there may be more" : "something may be waiting"}.</p>
        <button type="button" className={styles.quiet} onClick={open.retry}>Try again</button></div>}
      {done && items.length === 0 && <div className={`${styles.card} ${styles.clear}`}>
        <svg aria-hidden="true" width="52" height="52" viewBox="0 0 52 52"><circle cx="26" cy="26" r="26" fill="#1d7a4c"/><path d="m15 27 8 8 15-17" fill="none" stroke="#fff" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
        <p>Nothing needs a decision right now.</p>
      </div>}
      {more && <p><Link href="/check" className={styles.all}>See everything waiting ›</Link></p>}
    </div>
    {board.length > 0 && <section className={styles.todayBoard} aria-labelledby="your-jobs">
      <h2 className={styles.section} id="your-jobs">Your jobs</h2>
      <JobBoard jobs={board} label="Your jobs" facts={facts} items={onBoard} planned={planned}/>
    </section>}
  </div>;
}

export function NextToday({ planned = false }: { planned?: boolean }) {
  return <Frame active="today">{(workspace, open) => <Today workspace={workspace} open={open} planned={planned}/>}</Frame>;
}
