"use client";

// Jobs list, a job's four tabs and starting a new job, in the approved design.
// Routes: /api/jobs, /api/jobs/[id], /api/jobs/[id]/value, /api/jobs/[id]/things-to-check, /api/jobs/[id]/parties.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { jobsResponseV1, type JobSummary } from "../lib/contracts";
import { jobWorkspaceResponseV1, type JobWorkspaceResponse } from "@jobguard/api/workspace-contracts";
import { jobStatusLabels } from "../ui/workspace-lifecycle";
import { WalkIt } from "../ui/jobguard-app";
import { MoneyAtRiskList, useMoneyAtRisk } from "./money-at-risk";
import { UndoBar, useUndo } from "../ui/undo";
import { PracticeJobContext } from "../ui/practice-job-context";
import { SAMPLE_NOTE, addSampleParties, guideScope, readGuide, writeGuide } from "./guide-state";
import { FridayUpdateLink } from "./jobs/[id]/friday-update/link";
import { JobProgressBar } from "./job-progress";
import { NextStepBar } from "./next-step";
import { INVOICE_CHANGED_EVENT } from "../ui/customer-payment-status";
import { WorkStages, type WorkStageContent } from "./jobs/[id]/work/work-stages";
import { Card, Empty, Head, Icon, Legacy, Note, PHOTOS, Screen, Shell, Tag, agreedLine, useJobFacts, useAttention, onJobRefresh, type AttentionLink, catchLabel, paidExtrasKnown, type JobFacts, quoteLine, documentLine, known, money, readJson, shortDate, statusTag, useJobs, type JobValue, type Workspace } from "./designed-ui";

const LIST_SUBTITLE = "One place to manage the job, spot problems early and know what comes next.";

function jobPhoto(jobId: string): string {
  let hash = 0;
  for (let index = 0; index < jobId.length; index++) hash = (Math.imul(hash, 31) + jobId.charCodeAt(index)) >>> 0;
  return PHOTOS[hash % PHOTOS.length]!;
}

export function DesignedJobs() {
  return <Screen title="Your jobs." active="jobs">{workspace => <JobsList workspace={workspace}/>}</Screen>;
}

export function JobsList({ workspace }: { workspace: Workspace }) {
  const router = useRouter();
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const facts = useJobFacts(workspace.tenantId, (jobs ?? []).map(job => job.id));
  const attention = useAttention(workspace, jobs, facts);
  const [filter, setFilter] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const visible = useMemo(() => (jobs ?? []).filter(job => `${job.title} ${job.siteLabel} ${job.customerLabel}`.toLowerCase().includes(filter.toLowerCase())), [jobs, filter]);
  return <Shell workspace={workspace} title="Your jobs." subtitle={LIST_SUBTITLE} active="jobs" onSearch={() => searchRef.current?.focus()}>
    <Head kicker="MY WORK" title="All your jobs" text="One place for what was agreed, who is working, what arrived and what the job is worth." action={<button type="button" className="btn primary" onClick={() => router.push("/jobs/new")}>New job +</button>}/>
    <Card title="Jobs" action={<button type="button" className="btn primary small" onClick={() => router.push("/jobs/new")}>New job +</button>}>
      <div className="toolbar"><label className="search"><Icon name="search"/><input ref={searchRef} type="search" aria-label="Search jobs" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Search jobs, sites or customers…"/></label><Tag>{visible.length} {visible.length === 1 ? "job" : "jobs"}</Tag></div>
      <div data-testid="designed-jobs-list">
        {failed ? <Empty title="Your jobs did not load" text="Nothing changed. Refresh the page to try again."/>
          : jobs === null ? <Empty title="Loading your jobs…" text="This takes a moment."/>
          : visible.length === 0 ? <Empty title={jobs.length ? "No matching jobs" : "No jobs yet"} text={jobs.length ? "Try a shorter search or clear the search box." : "Start a new job to see it here."}>{!jobs.length && <button type="button" className="btn primary" onClick={() => router.push("/jobs/new")}>Start a new job</button>}</Empty>
          : visible.map(job => <article className="job-row" key={job.id}>
            <img className="job-photo" src={jobPhoto(job.id)} alt="Illustrative building"/>
            <div className="job-name"><strong>{job.title}</strong>{job.practice && <> <Tag>Practice job</Tag></>}<small>{[known(job.siteLabel) || "Site details needed", known(job.customerLabel) || "Customer details needed", job.updatedLabel].filter(Boolean).join(" · ")}</small><p>{quoteLine(job)} · {agreedLine(facts?.[job.id])} · {facts?.[job.id]?.payment?.paymentStatus ?? "Payment status unavailable"} · recorded by you, not bank-confirmed</p></div>
            <div className="job-side"><strong>{jobStatusLabels[job.status]}</strong>{attention.items.some(item => item.id === job.id) ? <Tag tone="amber">1 to check</Tag> : statusTag(job.status)}<button type="button" className="btn small" onClick={() => router.push(`/jobs/${job.id}/overview`)}>Open job →</button></div>
          </article>)}
      </div>
    </Card>
  </Shell>;
}

/** practice: whether ?practice=1 starts the guided practice job (off in the V2 pilot for now). */
export function DesignedNewJob({ hostedSpeech = false, pilot = false, practice: practiceOffered = true }: { hostedSpeech?: boolean; pilot?: boolean; practice?: boolean } = {}) {
  return <Screen title="Start a new job." active="jobs">{workspace => <NewJob workspace={workspace} hostedSpeech={hostedSpeech} pilot={pilot} practiceOffered={practiceOffered}/>}</Screen>;
}
function NewJob({ workspace, hostedSpeech, pilot, practiceOffered }: { workspace: Workspace; hostedSpeech: boolean; pilot: boolean; practiceOffered: boolean }) {
  const router = useRouter();
  // CW-22: /jobs/new?practice=1 is the guided first job's first step. It starts from the sample note, and the server
  // makes the draft and marks it as the firm's practice job in one transaction, so a refusal leaves no ordinary draft.
  // Server markup is the ordinary new-job page; the practice start swaps in once the address has been read.
  const [practice, setPractice] = useState(false);
  useEffect(() => setPractice(practiceOffered && new URLSearchParams(window.location.search).get("practice") === "1"), [practiceOffered]);
  const captured = (result: { jobId: string }) => {
    if (!practice) return;
    const scope = guideScope(workspace);
    writeGuide(scope, { ...readGuide(scope), active: true, step: 1, jobId: result.jobId, offered: true });
    // Made-up customer and site, so the practice quote can be previewed without typing. If this fails, the Work
    // page asks for them as on any job.
    void addSampleParties(result.jobId);
  };
  return <Shell workspace={workspace} title="Start a new job." subtitle="Describe the work in your own words. Complete Works makes a draft for you to check — nothing is sent yet." active="jobs">
    {practice && <Note><strong>Practice job.</strong> Nothing on it is sent, and it isn't counted in your figures.</Note>}
    <WalkIt key={practice ? "practice" : "own"} designed mode="own" hostedSpeech={hostedSpeech} pilot={pilot} tenantId={workspace.tenantId} close={() => router.push("/jobs")} reviewHref={id => `/jobs/${id}/review`}
      {...(practice ? { initialText: SAMPLE_NOTE, onCaptured: captured, practiceJob: true, pageSession: workspace.session.pageSession } : {})}/>
  </Shell>;
}

const partiesV1 = z.object({ current: z.object({
  customer: z.object({ name: z.string() }).nullable().optional(), payingParty: z.object({ name: z.string() }).nullable().optional(),
  site: z.object({ addressLines: z.array(z.string()), town: z.string().optional(), postcode: z.string().optional() }).nullable().optional(),
}).nullable() });
type Detail = { job: JobWorkspaceResponse["job"]; summary: JobSummary | null; value: JobValue | null; checks: number | null; photo: string; facts?: JobFacts | undefined; attentionReasons?: string[]; attentionComplete?: boolean; attentionFailed?: boolean; attentionLinks?: AttentionLink[] };
export type JobTab = "overview" | "work" | "money" | "records";

export function useJobDetail(jobId: string, tenantId: string, pageSession?: string) {
  const [detail, setDetail] = useState<Detail | null>(null), [failed, setFailed] = useState<"forbidden" | "unavailable" | null>(null);
  const [refresh, setRefresh] = useState(0);
  // The detail this hook last showed. An outage while refreshing the same job keeps it, so Work stays mounted
  // and a task being typed survives; a refusal (401/403/404) or another job still clears it.
  const shown = useRef<Detail | null>(null);
  useEffect(() => onJobRefresh([jobId], () => setRefresh(n => n + 1)), [jobId]);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    // Keep Work mounted while its commands refresh this same job. Clearing it
    // resets the proof, final-account and invoice panels between command steps.
    // The returned identity guard still hides a different job or tenant immediately.
    setFailed(null);
    const fail = (reason: "forbidden" | "unavailable") => { if (current) { shown.current = null; setDetail(null); setFailed(reason); } };
    const sameJob = shown.current?.job.id === jobId && shown.current.job.tenantId === tenantId;
    const outage = () => { if (!sameJob) fail("unavailable"); };
    const id = encodeURIComponent(jobId);
    (async () => {
      const response = await fetch(`/api/jobs/${id}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) { if ([401, 403, 404].includes(response.status)) fail("forbidden"); else outage(); return; }
      const { job } = jobWorkspaceResponseV1.parse(await response.json());
      if (job.id !== jobId || job.tenantId !== tenantId) throw new Error("WRONG_JOB_RESPONSE");
      const list = await readJson(`/api/jobs?tenantId=${encodeURIComponent(tenantId)}`, controller.signal, pageSession).then(raw => { const list = jobsResponseV1.parse(raw); if (list.tenantId !== tenantId || list.jobs.some(item => item.tenantId !== tenantId)) throw new Error("WRONG_WORKSPACE_RESPONSE"); return list.jobs; });
      if (current) setDetail(shown.current = { job, summary: list.find(item => item.id === job.id) ?? null, value: null, checks: null, photo: jobPhoto(job.id) });
    })().catch(error => {
      const message = error instanceof Error ? error.message : "";
      if (message === "UNAUTHENTICATED" || message === "FORBIDDEN") fail("forbidden");
      else if (message.startsWith("WRONG_") || message === "SESSION_CHANGED") fail("unavailable");
      else outage();
    });
    return () => { current = false; controller.abort(); };
  }, [tenantId, jobId, refresh, pageSession]);
  return { detail: detail?.job.id === jobId && detail.job.tenantId === tenantId ? detail : null, failed };
}

/** One job, any tab: the design's job header and tabs, with the tab's content below. */
export function DesignedJob({ jobId, tab, plan, stages, planned = false, fridayUpdate = false, children }: { jobId: string; tab: JobTab; plan?: ReactNode;
  /** CW-09: the Work tab's sections, by stage. */ stages?: WorkStageContent | undefined; planned?: boolean | undefined; fridayUpdate?: boolean; children?: ReactNode }) {
  return <Screen title="Your job" active="jobs">{workspace => <JobFrame key={`${workspace.tenantId}:${jobId}`} workspace={workspace} jobId={jobId} tab={tab} plan={plan} stages={stages} planned={planned} fridayUpdate={fridayUpdate}>{children}</JobFrame>}</Screen>;
}

function JobFrame({ workspace, jobId, tab, plan, stages, planned, fridayUpdate, children }: { workspace: Workspace; jobId: string; tab: JobTab; plan?: ReactNode;
  stages?: WorkStageContent | undefined; planned: boolean; fridayUpdate: boolean; children?: ReactNode }) {
  const router = useRouter();
  const { detail: loadedDetail, failed } = useJobDetail(jobId, workspace.tenantId, workspace.session.pageSession);
  // CW-34: the paid screen waits for this read, so on Money a failed one is tried again quietly.
  const facts = useJobFacts(workspace.tenantId, [jobId], false, tab === "money" && planned);
  const risk = useMoneyAtRisk(loadedDetail ? [loadedDetail.job] : null, facts);
  const attention = useAttention(workspace, loadedDetail?.summary ? [loadedDetail.summary] : null, facts);
  const detail = loadedDetail ? { ...loadedDetail, value: facts?.[jobId]?.value ?? null, facts: facts?.[jobId], checks: attention.items[0]?.reasons.length ?? (attention.complete ? 0 : null), attentionReasons: attention.items[0]?.reasons ?? [], attentionComplete: attention.complete, attentionFailed: attention.failed, attentionLinks: attention.items[0]?.links ?? [] } : null;
  if (failed || !detail) return <Shell workspace={workspace} title="Your job" subtitle="Overview, work, money and records — together." active="jobs">
    {failed ? <Card title={failed === "forbidden" ? "You cannot open this job" : "Your job could not load"}><div className="card-body"><p role="alert">{failed === "forbidden" ? "Use a job available to this practice session." : "Nothing changed. Refresh the page to try again."}</p><div style={{ marginTop: 18 }}><button type="button" className="btn primary" onClick={() => router.push("/jobs")}>Back to jobs</button></div></div></Card>
      : <Card title="Loading your job…"><div className="card-body"><p aria-live="polite">This takes a moment.</p></div></Card>}
  </Shell>;
  const { job, summary } = detail;
  const site = summary ? known(summary.siteLabel) : "", customer = summary ? known(summary.customerLabel) : "";
  const tabs: [JobTab, string][] = [["overview", "Overview"], ["work", "Work"], ["money", "Money"], ["records", "Records"]];
  // CW-22: the practice job's screens say so, and leave out sending, the customer link and approving extras.
  return <PracticeJobContext.Provider value={summary?.practice === true}><Shell workspace={workspace} title={job.title} subtitle={[site, customer].filter(Boolean).join(" · ") || "Site and customer details still needed"} active="jobs">
    {summary?.practice && <Note><strong>Practice job.</strong> Nothing on it is sent, and it isn't counted in your figures.</Note>}
    <div className="job-header"><Head kicker={`JOB ${job.id.slice(0, 8).toUpperCase()}`} title={job.title} text={[site || "Site details needed", customer || "Customer details needed"].join(" · ")}/></div>
    <div className="job-caption" style={{ margin: "-12px 0 19px" }} data-testid={`designed-job-${tab}`} data-job-id={job.id}>{statusTag(job.status)} {detail.attentionReasons.length ? <Tag tone="amber">Needs attention</Tag> : detail.attentionComplete ? <Tag tone="green">No current alerts</Tag> : <Tag>{detail.attentionFailed ? "Some job checks could not be loaded. Refresh the page to try again." : "Loading job checks…"}</Tag>} <span>Updated {shortDate(job.updatedAt)}</span></div>
    <JobProgressBar jobId={job.id} status={job.status} delivery={summary?.document.delivery} payment={detail.facts?.payment}/>
    {/* CW-13: money at risk on this job, one plain line each, each a link to the place to sort it out. */}
    <MoneyAtRiskList lines={risk?.[job.id]}/>
    <nav className="job-tabs" aria-label="Job sections">{tabs.map(([id, label]) => <button key={id} type="button" className={id === tab ? "active" : ""} aria-current={id === tab ? "page" : undefined} onClick={() => router.push(`/jobs/${job.id}/${id}`)}>{label}</button>)}</nav>
    {/* CW-05: the Friday update, for an agreed job or one under way, where its page is open. */}
    {fridayUpdate && (tab === "overview" || tab === "records") && (job.status === "accepted" || job.status === "live") && <FridayUpdateLink jobId={job.id}/>}
    {tab === "overview" ? <Overview detail={detail} site={site}/> : tab === "work" ? stages ? <WorkTab folded={<WorkStages status={job.status} planned={planned} stages={stages} chips={{ job: pendingLine(detail.value) }}/>}/> : <WorkTab plan={plan}>{children}</WorkTab> : tab === "money" ? <MoneyTab value={detail.value} status={job.status} facts={detail.facts}>{children}</MoneyTab> : <RecordsTab jobId={job.id}>{children}</RecordsTab>}
    {tab === "money" && planned && <JobPaidMoment jobId={job.id} facts={detail.facts}/>}
    {/* CW-04: Overview has its own "Next action" card; Work and Money get the sticky bar. CW-22: not on the practice
        job, which is never sent or started; the practice guide's own bar is its next step. */}
    {(tab === "work" || tab === "money") && !summary?.practice && <NextStepBar jobId={job.id} tab={tab} status={job.status} summary={summary} facts={detail.facts} planned={planned}/>}
  </Shell></PracticeJobContext.Provider>;
}

function nextAction(job: Detail["job"], summary: JobSummary | null, facts?: JobFacts): { title: string; body: string; label: string; tab: JobTab } {
  if (facts?.payment?.state === "paid" && facts.checksAvailable) return { title: "Customer invoices paid", body: "See the saved payments and job history. Payment alone does not confirm that site work is finished.", label: "See the money trail", tab: "money" };
  if (summary && (summary.document.delivery === "queued" || summary.document.delivery === "outcome_unknown")) return { title: "Check whether the quote was sent", body: documentLine(summary) + ".", label: "Check the quote", tab: "work" };
  switch (job.status) {
    case "draft": return { title: "Finish describing the work", body: "Check the draft before a quote is prepared. Nothing is sent yet.", label: "Open the draft", tab: "work" };
    case "quoting": return { title: "Price and send the quote", body: "Price the checked work, preview the quote, then choose to send it.", label: "Price the work", tab: "work" };
    case "accepted": return { title: "Start the work", body: "The customer said yes. Switch the job on when the work begins.", label: "Start the job", tab: "work" };
    case "live": return { title: "Keep the job record up to date", body: "Add proof photos and log any extra work as it happens, so nothing is forgotten.", label: "Record the work", tab: "work" };
    case "invoiced": return { title: "Watch for the customer’s payment", body: "The invoice is recorded. A payment you enter by hand is not a bank-confirmed receipt.", label: "Check the money", tab: "money" };
    case "paid": return { title: "Check the saved money records", body: "Review the invoices, payments and credits recorded for this job.", label: "See the money trail", tab: "money" };
    case "lost": return { title: "This job did not go ahead", body: "The record is kept for reference.", label: "Open the records", tab: "records" };
  }
}

function MoneyBlocks({ value, wide = false }: { value: JobValue | null; wide?: boolean }) {
  return <div className="detail-grid">
    <div className="detail-block"><small>Approved extras</small><strong>{money(value?.approvedExtras.pence)}</strong><p>Not automatically invoiced.</p></div>
    <div className="detail-block"><small>Invoiced</small><strong>{money(value?.invoicedGross.pence)}</strong><p>Including any VAT.</p></div>
    <div className="detail-block"><small>Recorded as paid</small><strong>{money(value?.recordedGross.pence)}</strong><p>Entered by hand, not bank-confirmed.</p></div>
    <div className="detail-block"><small>Still owed</small><strong>{money(value?.outstandingGross.pence)}</strong><p>Invoiced but not yet recorded as paid.</p></div>
    <div className={`detail-block ${wide ? "" : "wide"}`}><small>Priced extras waiting for a customer decision</small><strong>{value ? value.pendingExtras.length : "Not recorded yet"}</strong><p>Not included in the approved amounts above.</p></div>
  </div>;
}

export function Overview({ detail, site }: { detail: Detail; site: string }) {
  const router = useRouter();
  const { job, summary, value, checks, photo } = detail;
  // CW-35: discarding offers Undo for 10 seconds instead of asking "Are you sure?". The discard is only sent when Undo
  // closes, or straight away (kept alive) if the builder leaves the page first, so Undo restores the draft exactly.
  const [discarded, setDiscarded] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState("");
  const undo = useUndo();
  const open = (tab: JobTab) => router.push(`/jobs/${job.id}/${tab}`);
  async function sendDiscard(leaving: boolean) {
    if (!leaving) setDiscarding(true);
    try {
      const response = await fetch(`/api/jobs/${job.id}/discard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        keepalive: leaving,
        body: JSON.stringify({
          contractVersion: "draft_discard_v1",
          commandId: crypto.randomUUID(),
          expectedRevision: job.revision,
        }),
      });
      if (leaving) return;
      if (!response.ok) {
        setDiscarded(false);
        setDiscardError(response.status === 409
          ? "This draft changed in another window, so it was kept. Refresh the page, then discard it again if you still want to."
          : "We couldn’t discard this draft, so it is still here. Refresh the page and try again.");
        return;
      }
      router.push("/jobs");
    } catch {
      if (leaving) return;
      setDiscarded(false);
      setDiscardError("We couldn’t check whether the draft was discarded. Refresh the page to see it, then try again if it is still there.");
    } finally {
      if (!leaving) setDiscarding(false);
    }
  }
  function discardDraft() {
    setDiscardError("");
    setDiscarded(true);
    undo.offer({ message: "Draft discarded. Nothing was sent to a customer.", restore: () => setDiscarded(false), commit: sendDiscard });
  }
  const catchAction = detail.facts?.value?.catchAttention[0];
  const action = catchAction ? { title: "Review the saved extra", body: catchLabel(catchAction), label: "Open the extra", tab: "work" as const } : detail.facts?.blocker ? { title: "This bill stays locked", body: detail.facts.blocker, label: "Open Work / Final Check", tab: "work" as const } : nextAction(job, summary, detail.facts);
  return <>
    {(detail.attentionLinks ?? detail.attentionReasons?.map(label => ({ label, href: `/jobs/${job.id}/work#final-account-title` })) ?? []).map((link, i) => <Note key={i} tone="warning">{link.label} <a href={link.href}>{link.href.includes("#variation-") ? "Open saved extra →" : "Open Work / Final Check →"}</a></Note>)}
    {detail.attentionFailed && <p role="status">Some job checks could not be loaded. Refresh the page to try again.</p>}
    {!detail.attentionComplete && !detail.attentionFailed && <p role="status">Loading job checks…</p>}
    <div className="job-spot">
      <Card title="The job at a glance"><div className="photo-card"><img src={photo} alt="Illustrative photograph of a property"/><div className="photo-copy"><p className="photo-disclosure">Illustrative photograph of a property</p><div className="kicker">AGREED WORK</div><h3>{job.title}</h3><p style={{ fontSize: 12, lineHeight: 1.8 }}>{job.scopeIdentityIds.length ? `${job.scopeIdentityIds.length} confirmed ${job.scopeIdentityIds.length === 1 ? "item" : "items"} of work.` : "The agreed work has not been confirmed yet."}</p><div className="job-caption"><Tag tone="blue">{quoteLine(summary ?? { status: job.status, document: { kind: "unknown", reference: null, delivery: "unknown" } })}</Tag></div><button type="button" className="btn small" onClick={() => open("work")}>Open the work plan →</button></div></div></Card>
      <Card title="Next action"><div className="card-body"><div className="kicker">COMPLETE WORKS SUGGESTS</div><h3 style={{ fontSize: 17, margin: "8px 0" }}>{action.title}</h3><p>{action.body}</p><div style={{ marginTop: 20 }}><button type="button" className="btn primary wide" onClick={() => catchAction ? router.push(`/jobs/${job.id}/work#variation-${catchAction.id}`) : detail.facts?.blocker ? router.push(`/jobs/${job.id}/work#final-account-title`) : open(action.tab)}>{action.label} →</button></div>
        {job.status === "draft" && <div style={{ marginTop: 12, display: "grid", gap: 8 }}>
          {discarded || discarding
            ? <>{discarding && <p role="status">Discarding…</p>}<UndoBar undo={undo}/></>
            : <button type="button" className="btn wide" style={{ minHeight: 44 }} onClick={discardDraft}>Discard this draft</button>}
          {discardError && <p role="alert">{discardError}</p>}
        </div>}
      </div></Card>
    </div>
    <div className="two-col">
      <div><Card title="What Complete Works is watching" sub="The checks come from this job’s practice records." action={<button type="button" className="btn ghost small" onClick={() => open("work")}>See all →</button>}>
        {checks ? <article className="risk-row compact"><div className="risk-icon"><Icon name="alert"/></div><div className="risk-copy"><div className="risk-kicker"><span>{site || job.title}</span><Tag tone="amber">Needs attention</Tag></div><h3>{checks} {checks === 1 ? "thing" : "things"} to check on this job</h3><p>Review them before they cost you time or money.</p><div className="risk-source">Why we flagged it: Things to check on this job</div></div><div className="risk-action"><button type="button" className="btn small primary" onClick={() => open("work")}>Review →</button></div></article>
          : <Empty title={!detail.attentionComplete && !detail.attentionFailed ? "Loading job checks…" : checks === null || !detail.attentionComplete ? "Job checks unavailable" : detail.attentionReasons?.length ? "Review the items above" : "No urgent checks"} text={!detail.attentionComplete && !detail.attentionFailed ? "Checking the saved job records." : checks === null || !detail.attentionComplete ? "We could not load the checks for this job. Open Work to see them." : detail.attentionReasons?.length ? "Open Work to review the saved checks." : "Nothing in this job currently needs an owner decision."}/>}
      </Card></div>
      <div><Card title="Money on this job"><div className="card-body">
        <div className="detail-block"><small>Agreed with the customer</small><strong>{agreedLine(detail.facts)}</strong></div>
        <p>{detail.facts?.payment?.paymentStatus ?? "Payment status unavailable"} · recorded by you, not bank-confirmed</p>
        <MoneyBlocks value={value}/>
        <div className="divider"></div>
        <Note>These figures come from this job’s practice records. A manually entered payment is not a bank-confirmed receipt.</Note>
        <div style={{ marginTop: 14 }}><button type="button" className="btn small primary" onClick={() => open("money")}>See the money trail →</button></div>
      </div></Card></div>
    </div>
    <div style={{ marginTop: 18 }}><Card title="Coming up"><div className="mini-calendar">
      <div className="date-row"><strong>Status</strong><span>{jobStatusLabels[job.status]}</span></div>
      <div className="date-row"><strong>Quote or invoice</strong><span>{summary ? documentLine(summary) : "Not checked yet"}</span></div>
      <div className="date-row"><strong>Customer payment</strong><span>{detail.facts?.payment?.paymentStatus ?? "Payment status unavailable"} · recorded by you, not bank-confirmed</span></div>
      <div className="date-row"><strong>Last updated</strong><span>{shortDate(job.updatedAt)}</span></div>
      <button type="button" className="btn primary small" onClick={() => open("work")}>Review the work →</button>
    </div></Card></div>
  </>;
}

const pendingLine = (value: JobValue | null) => value?.pendingExtras.length
  ? `${value.pendingExtras.length} priced ${value.pendingExtras.length === 1 ? "extra" : "extras"} waiting` : null;

function WorkTab({ plan, folded, children }: { plan?: ReactNode; folded?: ReactNode; children?: ReactNode }) {
  return <>
    <div className="work-heading"><Head kicker="WORK / ONE CONNECTED JOB" title="Keep the work ready." text="The quote, materials, proof and extras belong to this job. A change here updates what Complete Works flags."/></div>
    {folded ?? <>
      {plan}
      {/* V2-SQ-I-1 (copied from #918): the work page wraps its own legacy panels, so its designed cards are not inside one. */}
      <section className="job-work-tools" aria-label="Job workspace">{children}</section>
    </>}
  </>;
}

// The event only asks to show the screen. The refreshed job-wide facts decide
// whether anything is owed and supply every figure. A reload never asks again.
export function JobPaidMoment({ jobId, facts }: { jobId: string; facts: JobFacts | undefined }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [invoiceId, setInvoiceId] = useState<string>();
  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ jobId: string; paidInvoiceId?: string }>).detail;
      if (detail?.jobId === jobId) setInvoiceId(detail.paidInvoiceId);
    };
    window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(INVOICE_CHANGED_EVENT, changed);
  }, [jobId]);
  useEffect(() => {
    if (!invoiceId || !facts) return;
    if (facts.paidExtras?.invoiceIds.includes(invoiceId)) { if (!dialog.current?.open) dialog.current?.showModal(); }
    // A read that failed or left something out says nothing yet: keep the request until one answers.
    else if (paidExtrasKnown(facts)) setInvoiceId(undefined);
  }, [facts, invoiceId]);
  if (!invoiceId || !facts?.paidExtras?.invoiceIds.includes(invoiceId)) return null;
  return <dialog ref={dialog} className="rr-assist" aria-labelledby="job-paid-title" onClose={() => setInvoiceId(undefined)}>
    <h2 id="job-paid-title">Job paid.</h2>
    <p style={{ fontSize: 20, lineHeight: 1.6 }}>Quoted {money(facts.agreed)}, extras kept {money(facts.value?.approvedExtras.pence)}, paid {money(facts.value?.recordedGross.pence)}.</p>
    <p>The quote and payment include any applicable VAT. Extras are before VAT.</p>
    <p>You recorded this {facts.paidExtras.pilot ? "payment" : "practice payment"}. We haven’t checked it with the bank.</p>
    <button type="button" className="btn primary" style={{ width: "100%", minHeight: 48 }} onClick={() => dialog.current?.close()}>Done</button>
  </dialog>;
}

export function MoneyTab({ value, facts, children }: { value: JobValue | null; status: JobSummary["status"]; facts?: JobFacts | undefined; children?: ReactNode }) {
  return <>
    <Head kicker="MONEY / ONE CONNECTED JOB" title="Follow every pound." text="Keep the quote, extras, invoices and payments separate — so nothing gets counted twice."/>
    <Card title="Where the money stands" action={<Tag tone="blue">From practice records</Tag>}><div className="card-body">
      <div className="detail-block"><small>Agreed with the customer</small><strong>{agreedLine(facts)}</strong></div>
      <p>{facts?.payment?.paymentStatus ?? "Payment status unavailable"} · recorded by you, not bank-confirmed</p>
      <MoneyBlocks value={value}/>
      <div style={{ marginTop: 16 }}><Note>An extra being approved does not mean it has been invoiced. An invoice being issued does not mean the customer has paid. A manually entered receipt does not prove bank settlement.</Note></div>
    </div></Card>
    {/* V2-SQ-I-3 (copied from #918): the money panels sit outside the legacy block; the money page wraps the mapped value receipt in its own. */}
    <div className="designed-money-stack">{children}</div>
  </>;
}

function RecordsTab({ jobId, children }: { jobId: string; children?: ReactNode }) {
  const router = useRouter();
  const [parties, setParties] = useState<z.infer<typeof partiesV1>["current"] | undefined>(undefined);
  useEffect(() => { let current = true; readJson(`/api/jobs/${encodeURIComponent(jobId)}/parties`).then(raw => { if (current) setParties(partiesV1.parse(raw).current); }).catch(() => { if (current) setParties(null); }); return () => { current = false; }; }, [jobId]);
  const site = parties?.site ? [...parties.site.addressLines, parties.site.town, parties.site.postcode].filter(Boolean).join(", ") : "";
  const links: [string, string, string][] = [["retention-records", "Retention records", "What is kept, for how long, and why."], ["evidence-holds", "Evidence holds", "Records held back from deletion while a question is open."], ["imports", "Imported records", "Files brought in from other systems."]];
  return <>
    <Head kicker="RECORDS / KEEP THE EVIDENCE" title="Know what happened, and why." text="Instructions, approvals and proof stay linked to the job, rather than scattered across apps."/>
    <div className="equal-col">
      <div>
        <Card title="Who and where" sub="The customer, the site and who pays, as recorded on this job."><div className="card-body">
          {parties === undefined ? <p aria-live="polite">Loading…</p> : <div className="detail-grid">
            <div className="detail-block"><small>Customer</small><strong>{parties?.customer?.name ?? "Not recorded yet"}</strong></div>
            <div className="detail-block"><small>Who pays</small><strong>{parties?.payingParty?.name ?? "Not recorded yet"}</strong></div>
            <div className="detail-block wide"><small>Site</small><strong>{site || "Not recorded yet"}</strong></div>
          </div>}
          <div style={{ marginTop: 14 }}><button type="button" className="btn small" onClick={() => router.push(`/jobs/${jobId}/work`)}>Change in Work →</button></div>
        </div></Card>
        <div style={{ marginTop: 18 }}><Card title="Kept records"><div className="work-list">{links.map(([path, title, text]) => <div className="work-item" key={path}><div className="work-item-icon"><Icon name="file"/></div><div className="work-text"><strong>{title}</strong><small>{text}</small></div><a className="btn small" href={`/jobs/${jobId}/${path}`}>Open →</a></div>)}</div></Card></div>
      </div>
      <div><Legacy label="Job diary and messages" cards>{children}</Legacy></div>
    </div>
  </>;
}
