"use client";

import { useState } from "react";
import { Card, Head, Shell, useJobs, type Workspace } from "../designed-ui";
import { featureMenu } from "./feature-menu";
import styles from "./feature-menu.module.css";

/** CW-27: More lists everything Complete Works does, under the five stages of a job, in job order. */
export function FeatureMenu({ workspace, practice = true }: { workspace: Workspace; practice?: boolean }) {
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const [chosen, setChosen] = useState<string | null>(null);
  const job = jobs?.find(item => item.id === chosen) ?? jobs?.[0] ?? null;
  const stages = featureMenu(job?.id ?? null, { practice });
  return <Shell workspace={workspace} title="Everything it does" subtitle="In the order a job goes: quote, plan, run, change and close." active="more">
    <Head kicker="EVERYTHING, IN JOB ORDER" title="Find any feature" text="Each one is listed once, under the stage of the job where you use it."/>
    <nav className={styles.stages} aria-label="Stages of a job" data-testid="designed-more">
      {stages.map(({ stage, title }) => <a key={stage} className="btn small" href={`#stage-${stage}`}>{title}</a>)}
    </nav>
    <div className={styles.job}>
      {jobs && jobs.length > 0
        ? <label>Job features open
          <select value={job?.id ?? ""} onChange={event => setChosen(event.currentTarget.value)}>
            {jobs.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select></label>
        : <p>{failed ? "Your jobs did not load, so job features can't open a job yet." : jobs ? "Job features open a job once you have one. Start with a new quote." : "Loading your jobs…"}</p>}
    </div>
    {stages.map(({ stage, title, intro, items }) => <div key={stage} style={{ marginTop: 16 }}>
      <Card title={title} sub={intro} id={`stage-${stage}`}>
        <ul className={`work-list ${styles.list}`} aria-label={title}>
          {items.map(item => <li key={item.label} className="work-item">
            {item.href
              ? <a className={styles.link} href={item.href}><span className="work-text"><strong>{item.label}</strong><small>{item.help}</small></span><span aria-hidden="true">→</span></a>
              : <span className={styles.link} aria-disabled="true"><span className="work-text"><strong>{item.label}</strong><small>{item.help}{jobs ? " Open a job first." : ""}</small></span></span>}
          </li>)}
        </ul>
      </Card>
    </div>)}
    {/* ACCOUNT-DELETE: both app stores need this to be easy to find inside the app. V2 only, like the page it opens. */}
    <div style={{ marginTop: 16 }}><Card title="Your account" id="your-account">
      <ul className={`work-list ${styles.list}`} aria-label="Your account"><li className="work-item">
        <a className={styles.link} href="/delete-account"><span className="work-text"><strong>Delete my account</strong><small>See what goes and what we have to keep first.</small></span><span aria-hidden="true">→</span></a>
      </li></ul>
    </Card></div>
  </Shell>;
}
