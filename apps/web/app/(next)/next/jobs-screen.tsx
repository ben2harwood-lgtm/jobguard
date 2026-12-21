"use client";

import Link from "next/link";
import { useState } from "react";
import { jobStatusLabels } from "../../ui/workspace-lifecycle";
import { known, useAttention, useJobFacts, useJobs, type JobFacts, type Workspace } from "../../(designed)/designed-ui";
import { nextStep, useLiveWork } from "../../(designed)/next-step";
import type { JobSummary } from "../../lib/contracts";
import { Frame, Heading, JobsFailed, Loading, type Open } from "./frame";
import { isFinished, jobStage, jobsHeading, jobsInOrder, STAGES } from "./job-stage";
import { todayItems, type TodayItem } from "./today-items";
import styles from "./frame.module.css";

// DB-C3: the new jobs list, from the reads today's list makes. Nothing here changes data.

export const jobHref = (jobId: string) => `/next/jobs/${jobId}`;

function Bars({ stage }: { stage: ReturnType<typeof jobStage> }) {
  if (!stage) return null;
  return <span className={styles.bars} role="img" aria-label={stage.done ? "All stages done" : `${STAGES[stage.now]} stage`}>
    {STAGES.map((name, index) => <span key={name} data-bar={stage.done || index < stage.now ? "done" : index === stage.now ? "now" : "later"}/>)}
  </span>;
}

/** The one line under the bars: what Today says about the job, otherwise its next step. */
function Where({ job, facts, item, planned }: { job: JobSummary; facts: JobFacts | undefined; item: TodayItem | undefined; planned: boolean }) {
  const work = useLiveWork(job.id, !item && job.status === "live");
  if (item) return <span className={`${styles.where} ${styles.amber}`}>{item.title}</span>;
  if (job.status === "lost") return <span className={`${styles.where} ${styles.quietWords}`}>{jobStatusLabels.lost}</span>;
  if (!facts?.checksAvailable) return <span className={`${styles.where} ${styles.quietWords}`}>Couldn’t check this job</span>;
  const step = nextStep({ jobId: job.id, status: job.status, summary: job, facts, work, planned });
  return step && <span className={styles.where}>{step.label}</span>;
}

/** Cards on a phone; on a wide screen the same rows as one board with the five stages named across the top. */
export function JobBoard({ jobs, label, facts, items, planned }: { jobs: readonly JobSummary[]; label: string; facts: Record<string, JobFacts> | null; items: ReadonlyMap<string, TodayItem>; planned: boolean }) {
  if (jobs.length === 0) return null;
  return <div className={styles.board}>
    <div className={styles.boardHead} aria-hidden="true"><span>Job</span><span className={styles.stageNames}>{STAGES.map(name => <span key={name}>{name}</span>)}</span><span>Where it is</span></div>
    <ul className={styles.jobList} aria-label={label}>{jobs.map(job => <JobCard key={job.id} job={job} facts={facts?.[job.id]} item={items.get(job.id)} planned={planned}/>)}</ul>
  </div>;
}

/** Today's first item for each job that has one. */
export function firstItems(items: readonly TodayItem[]) {
  const first = new Map<string, TodayItem>();
  for (const item of items) if (!first.has(item.jobId)) first.set(item.jobId, item);
  return first;
}

function JobCard({ job, facts, item, planned }: { job: JobSummary; facts: JobFacts | undefined; item: TodayItem | undefined; planned: boolean }) {
  const customer = known(job.customerLabel), stage = jobStage(job, facts);
  return <li><Link href={jobHref(job.id)} className={`${styles.card} ${styles.jobCard}`}>
    <span className={styles.jobTop}><strong>{customer || job.title}</strong>{stage && <span className={styles.stage}>{STAGES[stage.now]}</span>}</span>
    <span className={styles.quietWords}>{customer ? job.title : "Add who it’s for"}</span>
    <Bars stage={stage}/>
    <Where job={job} facts={facts} item={item} planned={planned}/>
  </Link></li>;
}

function Jobs({ workspace, open, planned }: { workspace: Workspace; open: Open; planned: boolean }) {
  const { jobs, failed: jobsFailed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const facts = useJobFacts(workspace.tenantId, (jobs ?? []).map(job => job.id));
  const attention = useAttention(workspace, jobs, facts, 0, jobsFailed);
  const [filter, setFilter] = useState("");
  const [showFinished, setShowFinished] = useState(false);

  if (jobsFailed) return <JobsFailed retry={open.retry}/>;
  if (!jobs || attention.loading) return <Loading/>;
  if (jobs.length === 0) return <><Heading>{jobsHeading(jobs)}</Heading>
    <div className={`${styles.card} ${styles.column}`}><h2 className={styles.title}>No jobs yet.</h2><p className={styles.words}>Say your first one and it shows up here.</p></div></>;

  const first = firstItems(todayItems(jobs, attention.items, facts, workspace.decisions));
  const ordered = jobsInOrder(jobs, [...first.keys()]);
  const search = jobs.length > 8;
  const wanted = search ? filter.trim().toLowerCase() : "";
  const found = wanted ? ordered.filter(job => `${job.title} ${job.siteLabel} ${job.customerLabel}`.toLowerCase().includes(wanted)) : null;
  const list = (shown: readonly JobSummary[], label: string) => <JobBoard jobs={shown} label={label} facts={facts} items={first} planned={planned}/>;
  const finished = ordered.filter(isFinished);
  return <>
    <Heading>{jobsHeading(jobs)}</Heading>
    <div className={styles.wide}>
      {search && <input type="search" className={styles.find} aria-label="Find a job" placeholder="Find a job" value={filter} onChange={event => setFilter(event.currentTarget.value)}/>}
      {found
        ? found.length ? list(found, "Jobs found") : <p className={styles.words} role="status">No jobs match that. Try fewer letters.</p>
        : <>
          {list(ordered.filter(job => !isFinished(job)), "Jobs")}
          {finished.length > 0 && <p><button type="button" className={styles.quiet} aria-expanded={showFinished} onClick={() => setShowFinished(shown => !shown)}>Finished jobs</button></p>}
          {showFinished && list(finished, "Finished jobs")}
        </>}
      {(attention.failed || !attention.complete) && <div className={styles.card}><p className={styles.words} role="status">Some jobs couldn’t be checked, so something may be waiting.</p>
        <button type="button" className={styles.quiet} onClick={open.retry}>Try again</button></div>}
    </div>
  </>;
}

export function NextJobs({ planned = false }: { planned?: boolean }) {
  return <Frame active="jobs">{(workspace, open) => <Jobs workspace={workspace} open={open} planned={planned}/>}</Frame>;
}
