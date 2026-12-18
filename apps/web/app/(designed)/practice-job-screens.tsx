"use client";

// CW-22 guided first job: the offer on a new firm's Today, the reopen screen under More, and the last step's read-only
// final account. The practice job is the firm's own, marked by migration 2345: never sent, never counted.
// Routes: /api/jobs (practice flag), /api/jobs/[id]/quotes, /api/jobs/[id]/variations.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { quoteWorkspaceResponseV1 } from "@jobguard/api/quote-contracts";
import { variationWorkspaceResponseV1 } from "@jobguard/api/variation-contracts";
import { Card, Empty, Note, Screen, Shell, money, useJobs, type Workspace } from "./designed-ui";
import { GUIDE_EVENT, GUIDE_STEPS, NO_GUIDE, readGuide, stepPath, writeGuide, type Guide } from "./guide-state";
import { PRACTICE_APPROVAL_NOTE } from "../ui/practice-job-context";

const tap = { minHeight: 48 } as const;
const OFFER_TEXT = "Five short steps on a sample job: hear a job note, check the prices, see the quote, add an extra and see the final account. A practice job is never sent and isn't counted in your figures.";

function useGuide(tenantId: string): Guide {
  const [guide, setGuide] = useState<Guide>(NO_GUIDE);
  useEffect(() => {
    const load = () => setGuide(readGuide(tenantId));
    load();
    window.addEventListener(GUIDE_EVENT, load);
    return () => window.removeEventListener(GUIDE_EVENT, load);
  }, [tenantId]);
  return guide;
}

/** Starts the steps from the beginning, with a new practice job. */
function start(tenantId: string, push: (path: string) => void) {
  writeGuide(tenantId, { active: true, step: 1, jobId: null, offered: true });
  push(stepPath(1, null));
}

/** On a firm's first sign-in (no jobs of its own yet), once. "Not now" leaves it under More. */
export function PracticeOffer({ tenantId }: { tenantId: string }) {
  const router = useRouter();
  const guide = useGuide(tenantId);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready || guide.offered) return null;
  return <section className="rr-glass card card-body" data-testid="practice-offer" aria-label="Try it with a practice job" style={{ marginBottom: 16 }}>
    <h2 style={{ marginTop: 0 }}>Try it with a practice job (2 minutes)</h2>
    <p>{OFFER_TEXT}</p>
    <div style={{ display: "flex", gap: 8 }}>
      <button type="button" className="btn primary" style={{ ...tap, flex: 1 }} data-testid="practice-offer-start" onClick={() => start(tenantId, router.push)}>Try it</button>
      <button type="button" className="btn ghost" style={tap} onClick={() => writeGuide(tenantId, { ...guide, offered: true })}>Not now</button>
    </div>
  </section>;
}

export function DesignedPracticeJob() {
  return <Screen title="Try it with a practice job." active="more">{workspace => <PracticeStart workspace={workspace}/>}</Screen>;
}

/** Under More: reopen the practice job where its quote is, or start again with a new one. */
function PracticeStart({ workspace }: { workspace: Workspace }) {
  const router = useRouter();
  const guide = useGuide(workspace.tenantId);
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const existing = jobs?.filter(job => job.practice).at(-1) ?? null;
  const reopen = () => {
    if (!existing) return;
    writeGuide(workspace.tenantId, { ...guide, active: true, step: 2, jobId: existing.id, offered: true });
    router.push(stepPath(2, existing.id));
  };
  return <Shell workspace={workspace} title="Try it with a practice job." subtitle={OFFER_TEXT} active="more">
    <Card title="Try it with a practice job (2 minutes)"><div className="card-body" data-testid="practice-start">
      <p>{OFFER_TEXT}</p>
      {failed ? <p role="alert">Your jobs did not load. Refresh the page to try again.</p> : !jobs ? <p role="status">Loading…</p>
        : <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {existing && <button type="button" className="btn primary" style={tap} data-testid="practice-reopen" onClick={reopen}>Open your practice job again</button>}
          <button type="button" className={existing ? "btn" : "btn primary"} style={tap} data-testid="practice-start-new" onClick={() => start(workspace.tenantId, router.push)}>{existing ? "Start again with a new practice job" : "Start"}</button>
        </div>}
    </div></Card>
  </Shell>;
}

export function DesignedPracticeFinalAccount() {
  return <Screen title="Your final account." active="more">{workspace => <PracticeFinalAccount workspace={workspace}/>}</Screen>;
}

type Account = { quoteLines: number; quoteNet: number; extras: { description: string; pence: number }[] };

/** Step 5: the final account as it would be built, read-only. The quote's saved lines plus the drafted extras. */
function PracticeFinalAccount({ workspace }: { workspace: Workspace }) {
  const guide = useGuide(workspace.tenantId);
  const { jobs } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const jobId = guide.jobId ?? jobs?.filter(job => job.practice).at(-1)?.id ?? null;
  const [account, setAccount] = useState<Account | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    void (async () => {
      const read = async (path: string) => {
        const response = await fetch(path, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("unavailable");
        return response.json() as Promise<unknown>;
      };
      const [quote, extras] = await Promise.all([read(`/api/jobs/${jobId}/quotes`).then(body => quoteWorkspaceResponseV1.parse(body)),
        read(`/api/jobs/${jobId}/variations`).then(body => variationWorkspaceResponseV1.parse(body))]);
      const latest = quote.revisions.at(-1);
      setAccount({
        quoteLines: (latest?.lines ?? []).filter(line => line.included).length,
        quoteNet: latest?.netPence ?? 0,
        extras: extras.variations.flatMap(extra => {
          const current = extra.revisions.find(revision => revision.id === extra.currentRevisionId);
          return current && !current.rejected ? [{ description: current.description, pence: current.signedDeltaPence }] : [];
        }),
      });
    })().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [jobId]);
  const extrasNet = account?.extras.reduce((sum, extra) => sum + extra.pence, 0) ?? 0;
  return <Shell workspace={workspace} title="Your final account." subtitle={GUIDE_STEPS[4].help} active="more">
    <Card title="Final account (practice view)"><div className="card-body" data-testid="practice-final-account">
      <Note><strong>Practice view.</strong> {PRACTICE_APPROVAL_NOTE} Nothing here is sent or counted.</Note>
      {!jobId ? <Empty title="No practice job yet" text="Start the practice job from More."/>
        : failed ? <p role="alert">The final account could not load. Refresh the page to try again.</p>
        : !account ? <p role="status">Loading…</p>
        : <dl>
          <div className="date-row"><dt><strong>Quote</strong> ({account.quoteLines} {account.quoteLines === 1 ? "line" : "lines"})</dt><dd data-testid="practice-final-quote">{money(account.quoteNet)}</dd></div>
          {account.extras.map((extra, index) => <div className="date-row" key={`e${index}`}><dt>Extra: {extra.description} (not yet approved)</dt><dd>{money(extra.pence)}</dd></div>)}
          <div className="date-row"><dt><strong>Final account, before VAT</strong></dt><dd data-testid="practice-final-total"><strong>{money(account.quoteNet + extrasNet)}</strong></dd></div>
        </dl>}
    </div></Card>
  </Shell>;
}
