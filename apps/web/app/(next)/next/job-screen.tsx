"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { known, useAttention, useJobFacts, type Workspace } from "../../(designed)/designed-ui";
import { useJobDetail } from "../../(designed)/jobs-screens";
import { nextStep, useLiveWork } from "../../(designed)/next-step";
import { Frame, Heading, Rows, type Open } from "./frame";
import { stageRows } from "./job-rows";
import { jobStage, STAGES } from "./job-stage";
import { todayItems } from "./today-items";
import styles from "./frame.module.css";

// DB-C4: one job, its five stages and one next step. The reads and the discard step are today's job page's own.

/** Today's "Discard this draft", with its confirm step, on the same route and the same revision check. */
function Discard({ jobId, revision }: { jobId: string; revision: unknown }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function discard() {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/jobs/${jobId}/discard`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ contractVersion: "draft_discard_v1", commandId: crypto.randomUUID(), expectedRevision: revision }),
      });
      if (!response.ok) {
        setError(response.status === 409 ? "This draft changed. Refresh the page before trying again." : "We couldn’t discard this draft. Refresh the page and try again.");
        return;
      }
      router.push("/next/jobs");
    } catch {
      setError("We couldn’t check whether the draft was discarded. Refresh the page and try again.");
    } finally { setBusy(false); }
  }
  if (!confirm) return <p><button type="button" className={styles.quiet} onClick={() => setConfirm(true)}>Discard this draft</button></p>;
  return <div className={styles.card}>
    <p className={styles.words}>Discarding hides this draft. Nothing was sent to a customer.</p>
    <div className={styles.pair}>
      <button type="button" className={styles.quiet} disabled={busy} onClick={() => void discard()}>{busy ? "Discarding…" : "Yes, discard it"}</button>
      <button type="button" className={styles.quiet} disabled={busy} onClick={() => { setConfirm(false); setError(""); }}>Keep it</button>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Job({ workspace, open, jobId, planned, pagesOn }: { workspace: Workspace; open: Open; jobId: string; planned: boolean; pagesOn: boolean }) {
  const { detail, failed } = useJobDetail(jobId, workspace.tenantId, workspace.session.pageSession);
  const facts = useJobFacts(workspace.tenantId, [jobId]);
  const summary = detail?.summary ?? null;
  const attention = useAttention(workspace, detail ? (summary ? [summary] : []) : null, facts);
  const status = detail?.job.status;
  const work = useLiveWork(jobId, status === "live");
  const [chosen, setChosen] = useState<number | null>(null);

  if (failed === "forbidden") return <><Heading>You can’t open this job.</Heading>
    <div className={`${styles.card} ${styles.column}`}><Link href="/next/jobs" className={styles.press}>Back to jobs</Link></div></>;
  if (failed) return <><Heading>This job didn’t load.</Heading>
    <div className={`${styles.card} ${styles.column}`}><p className={styles.words} role="alert">Nothing has changed.</p>
      <button type="button" className={styles.press} onClick={open.retry}>Try again</button></div></>;
  if (!detail || !status || attention.loading) return <><Heading>Opening the job…</Heading>
    <div className={`${styles.card} ${styles.column}`} aria-hidden="true"><span className={styles.ghost}/><span className={styles.ghost}/></div></>;

  const job = detail.job, checks = facts?.[jobId];
  const customer = summary ? known(summary.customerLabel) : "";
  const item = summary ? todayItems([summary], attention.items, facts, workspace.decisions)[0] : undefined;
  const step = nextStep({ jobId, status, summary, facts: checks, work, planned });
  // The one main button: the job's first Today item, otherwise its next step. A lost job has none.
  const go = status === "lost" ? null : item ? { label: item.button, href: item.href, why: item.title }
    : step && { label: step.label, href: `/jobs/${jobId}/${step.tab}${step.anchor}`, why: "" };
  const stage = jobStage(job, checks);
  const shown = chosen ?? stage?.now ?? 0;
  const barOf = (index: number) => !stage ? "later" : stage.done || index < stage.now ? "done" : index === stage.now ? "now" : "later";
  const rows = stageRows(jobId, status, pagesOn);
  return <div className={styles.jobPage}>
    <div className={styles.jobHead}>
      <Heading>{customer || job.title}</Heading>
      <p className={styles.sub}>{customer ? job.title : "Add who it’s for"}</p>
    </div>
    <div className={styles.stages} role="group" aria-label={!stage ? "Stages" : stage.done ? "All stages done" : `${STAGES[stage.now]} stage`}>
      {STAGES.map((name, index) => <button key={name} type="button" aria-pressed={index === shown} onClick={() => setChosen(index)}>
        <span data-bar={barOf(index)}/>{name}
      </button>)}
    </div>
    {/* A phone shows the chosen stage; a wide screen shows all five side by side. */}
    <div className={styles.columns}>
      {STAGES.map((name, index) => <section key={name} className={styles.stageColumn} data-shown={index === shown}>
        <h2 className={styles.stageHead}><span data-bar={barOf(index)}/>{name}{barOf(index) !== "later" && <small>{barOf(index) === "done" ? "Done" : "Now"}</small>}</h2>
        <Rows label={name} rows={rows[index]!}/>
        {status === "draft" && index === 0 && <Discard jobId={jobId} revision={job.revision}/>}
      </section>)}
    </div>
    {(!checks?.checksAvailable || attention.failed) && <div className={styles.card}><p className={styles.words} role="status">Some checks didn’t load, so there may be more to do.</p>
      <button type="button" className={styles.quiet} onClick={open.retry}>Try again</button></div>}
    {go && <div className={styles.go}>
      {go.why && <p className={styles.amber}>{go.why}</p>}
      <Link href={go.href} className={styles.press}>{go.label}</Link>
    </div>}
  </div>;
}

export function NextJob({ jobId, planned = false, pagesOn = false }: { jobId: string; planned?: boolean; pagesOn?: boolean }) {
  return <Frame active="jobs" back={{ href: "/next/jobs", label: "Jobs" }}>{(workspace, open) =>
    <Job key={jobId} workspace={workspace} open={open} jobId={jobId} planned={planned} pagesOn={pagesOn}/>}</Frame>;
}
