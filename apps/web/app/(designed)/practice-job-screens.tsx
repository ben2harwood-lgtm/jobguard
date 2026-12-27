"use client";

// CW-22 guided first job: the offer on a new firm's Today, the reopen screen under More, and the last step's read-only
// final account. The practice job is the firm's own, marked by migration 2345: never sent, never counted.
// Steps 4 and 5 are practice screens laid out like the real extras and final account: extras belong to a started job,
// and a practice job is never started, so the sample extra is kept in this browser only and never stored.
// Routes: /api/jobs (practice flag), /api/jobs/[id]/quotes.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { quoteWorkspaceResponseV1 } from "@jobguard/api/quote-contracts";
import { Card, Empty, Note, Screen, Shell, money, useJobs, type Workspace } from "./designed-ui";
import { GUIDE_EVENT, GUIDE_STEPS, NO_GUIDE, SAMPLE_EXTRA, deadlineSignal, guideScope, readGuide, stepPath, writeGuide, type Guide, type GuideScope } from "./guide-state";

const tap = { minHeight: 48 } as const;
const OFFER_TEXT = "Five short steps on a sample job: hear a job note, check the prices, see the quote, add an extra and see the final account. A practice job is never sent and isn't counted in your figures.";

function useGuide(scope: GuideScope | null): Guide {
  const [guide, setGuide] = useState<Guide>(NO_GUIDE);
  useEffect(() => {
    const load = () => setGuide(readGuide(scope));
    load();
    window.addEventListener(GUIDE_EVENT, load);
    return () => window.removeEventListener(GUIDE_EVENT, load);
  }, [scope]);
  return guide;
}

/** Starts the steps from the beginning, with a new practice job. */
function start(scope: GuideScope | null, push: (path: string) => void) {
  writeGuide(scope, { active: true, step: 1, jobId: null, offered: true, extra: null });
  push(stepPath(1, null));
}

/** On a firm's first sign-in (no jobs of its own yet), once. "Not now" leaves it under More. */
export function PracticeOffer({ scope }: { scope: GuideScope | null }) {
  const router = useRouter();
  const guide = useGuide(scope);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready || !scope || guide.offered) return null;
  return <section className="rr-glass card card-body" data-testid="practice-offer" aria-label="Try it with a practice job" style={{ marginBottom: 16 }}>
    <h2 style={{ marginTop: 0 }}>Try it with a practice job (2 minutes)</h2>
    <p>{OFFER_TEXT}</p>
    <div style={{ display: "flex", gap: 8 }}>
      <button type="button" className="btn primary" style={{ ...tap, flex: 1 }} data-testid="practice-offer-start" onClick={() => start(scope, router.push)}>Try it</button>
      <button type="button" className="btn ghost" style={tap} onClick={() => writeGuide(scope, { ...guide, offered: true })}>Not now</button>
    </div>
  </section>;
}

export function DesignedPracticeJob() {
  return <Screen title="Try it with a practice job." active="more">{workspace => <PracticeStart workspace={workspace}/>}</Screen>;
}

/** Under More: reopen the practice job where its quote is, or start again with a new one. */
function PracticeStart({ workspace }: { workspace: Workspace }) {
  const router = useRouter();
  const guide = useGuide(guideScope(workspace));
  const { jobs, failed } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const existing = jobs?.filter(job => job.practice).at(-1) ?? null;
  const reopen = () => {
    if (!existing) return;
    writeGuide(guideScope(workspace), { ...guide, active: true, step: 2, jobId: existing.id, offered: true });
    router.push(stepPath(2, existing.id));
  };
  return <Shell workspace={workspace} title="Try it with a practice job." subtitle={OFFER_TEXT} active="more">
    <Card title="Try it with a practice job (2 minutes)"><div className="card-body" data-testid="practice-start">
      <p>{OFFER_TEXT}</p>
      {failed ? <p role="alert">Your jobs did not load. Refresh the page to try again.</p> : !jobs ? <p role="status">Loading…</p>
        : <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {existing && <button type="button" className="btn primary" style={tap} data-testid="practice-reopen" onClick={reopen}>Open your practice job again</button>}
          <button type="button" className={existing ? "btn" : "btn primary"} style={tap} data-testid="practice-start-new" onClick={() => start(guideScope(workspace), router.push)}>{existing ? "Start again with a new practice job" : "Start"}</button>
        </div>}
    </div></Card>
  </Shell>;
}

/** Pounds typed by the builder as whole pence, or null: digits with up to two decimals, more than nothing. */
export function practicePence(typed: string): number | null {
  const match = /^£?\s*(\d{1,5})(?:\.(\d{1,2}))?$/u.exec(typed.trim());
  if (!match) return null;
  const pence = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return pence > 0 ? pence : null;
}

const PRACTICE_EXTRA_NOTE = "This extra is only kept on this phone. On a real job you add extras on the job's Work page once it has started, and your customer approves each one by link.";

export function DesignedPracticeExtra() {
  return <Screen title="Add an extra." active="more">{workspace => <PracticeExtra workspace={workspace}/>}</Screen>;
}

/** Step 4: the real extras form's fields, pre-filled with a sample the builder can change, then "added" to this browser. */
function PracticeExtra({ workspace }: { workspace: Workspace }) {
  const guide = useGuide(guideScope(workspace));
  const [description, setDescription] = useState<string>(SAMPLE_EXTRA.description);
  const [amount, setAmount] = useState((SAMPLE_EXTRA.pence / 100).toFixed(2));
  const pence = practicePence(amount), words = description.trim();
  const add = () => { if (pence !== null && words) writeGuide(guideScope(workspace), { ...guide, extra: { description: words.slice(0, 200), pence } }); };
  return <Shell workspace={workspace} title="Add an extra." subtitle={GUIDE_STEPS[3].help} active="more">
    <Card title="Extra work and omissions"><div className="card-body" data-testid="practice-extra">
      <Note><strong>Practice view.</strong> {PRACTICE_EXTRA_NOTE}</Note>
      <h3>Record changed work</h3>
      <section className="variation-entry form">
        <label>Description<input aria-label="Description" value={description} maxLength={200} onChange={event => setDescription(event.target.value)}/></label>
        <label>Price (£)<input aria-label="Extra price (£)" inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)}/></label>
        {pence === null && <p role="alert">Type the price in pounds, for example 95 or 95.50.</p>}
        <button type="button" className="btn primary" style={tap} data-testid="practice-extra-add" disabled={pence === null || !words} onClick={add}>Add proposed variation</button>
      </section>
      {guide.extra && <article className="card card-body" data-testid="practice-extra-added"><h3>{guide.extra.description}</h3><p>Proposed — not billable · {money(guide.extra.pence)}</p></article>}
    </div></Card>
  </Shell>;
}

export function DesignedPracticeFinalAccount() {
  return <Screen title="Your final account." active="more">{workspace => <PracticeFinalAccount workspace={workspace}/>}</Screen>;
}

type Account = { quoteLines: number; quoteNet: number };
const ACCOUNT_TIMEOUT_MS = 10_000;

/** Step 5: the final account as it would be built, read-only: the quote's saved lines. Step 4's sample extra shows as
 * waiting for approval and stays out of the total, as an unapproved extra does on a real job. */
function PracticeFinalAccount({ workspace }: { workspace: Workspace }) {
  const guide = useGuide(guideScope(workspace));
  const { jobs } = useJobs(workspace.tenantId, workspace.session.pageSession);
  const jobId = guide.jobId ?? jobs?.filter(job => job.practice).at(-1)?.id ?? null;
  const [account, setAccount] = useState<Account | null>(null), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  // One read, with a time limit: a read that never answers shows the same Try again as one that fails.
  useEffect(() => {
    if (!jobId) return;
    setFailed(false);
    const controller = new AbortController();
    const deadline = deadlineSignal(controller.signal, ACCOUNT_TIMEOUT_MS);
    void (async () => {
      const response = await fetch(`/api/jobs/${jobId}/quotes`, { cache: "no-store", signal: deadline.signal });
      if (!response.ok) throw new Error("unavailable");
      const latest = quoteWorkspaceResponseV1.parse(await response.json()).revisions.at(-1);
      setAccount({ quoteLines: (latest?.lines ?? []).filter(line => line.included).length, quoteNet: latest?.netPence ?? 0 });
    })().catch(() => { if (!controller.signal.aborted) setFailed(true); }).finally(deadline.clear);
    return () => controller.abort();
  }, [jobId, attempt]);
  const extra = guide.extra;
  return <Shell workspace={workspace} title="Your final account." subtitle={GUIDE_STEPS[4].help} active="more">
    <Card title="Final account"><div className="card-body" data-testid="practice-final-account">
      <Note><strong>Practice view.</strong> Nothing here is sent or counted. On a real job the customer approves each extra by link before it goes on the bill.</Note>
      {!jobId ? <Empty title="No practice job yet" text="Start the practice job from More."/>
        : failed ? <p role="alert" data-testid="practice-final-failed">The final account could not load. <button type="button" className="btn small" style={tap} data-testid="practice-final-retry" onClick={() => setAttempt(value => value + 1)}>Try again</button></p>
        : !account ? <p role="status">Loading…</p>
        : <dl>
          <div className="date-row"><dt><strong>Quote</strong> ({account.quoteLines} {account.quoteLines === 1 ? "line" : "lines"})</dt><dd data-testid="practice-final-quote">{money(account.quoteNet)}</dd></div>
          <div className="date-row"><dt><strong>Final account, before VAT</strong></dt><dd data-testid="practice-final-total"><strong>{money(account.quoteNet)}</strong></dd></div>
        </dl>}
      {account && extra && <article className="card card-body" data-testid="practice-final-extra-pending">
        <h3 style={{ marginTop: 0 }}>Waiting for approval</h3>
        <p>Extra: {extra.description} · <span data-testid="practice-final-extra">{money(extra.pence)}</span></p>
        <p className="helper">Not in the total yet. It goes on the final account once your customer approves it.</p>
      </article>}
    </div></Card>
  </Shell>;
}
