"use client";

import * as React from "react";
import { z } from "zod";
import { Card, Note, Screen, Shell } from "../designed-ui";
import { PAGE_SESSION_HEADER } from "../../lib/page-session-header";
import { gettingStartedSteps, stepsLeft, type CrewContact, type Profile, type Rate, type Read, type Step } from "./steps";

// V2-DF-17 (Q148): "Getting started". Reads the firm's details, prices and crew that other screens already save, and
// links to each. It writes nothing.
const firmView = z.object({ profile: z.object({ tradingName: z.string(), addressLines: z.array(z.string()) }).passthrough().nullable(),
  canSave: z.boolean() }).passthrough();
const rateList = z.object({ rates: z.array(z.object({ kind: z.string() }).passthrough()), canEdit: z.boolean() }).passthrough();
const crewList = z.object({ crew: z.array(z.object({ crewId: z.string() }).passthrough()), canEdit: z.boolean() }).passthrough();

/** The whole page ends: signed out, or signed in as someone else in another tab (the reads are bound to this page). */
export class PageEnded extends Error { constructor(readonly reason: "signed_out" | "switched") { super(reason); } }

/** One source, validated: a malformed answer is "not checked", never a crash or a count of broken rows. */
async function read<T>(path: string, pick: (body: unknown) => { value: T; canEdit: boolean } | undefined, request: typeof fetch,
  pageSession: string | undefined): Promise<Read<T>> {
  let response: Response;
  try { response = await request(path, { cache: "no-store", ...(pageSession ? { headers: { [PAGE_SESSION_HEADER]: pageSession } } : {}) }); }
  catch { return { ok: false }; }
  if (response.status === 401) throw new PageEnded("signed_out");
  if (response.status === 409) throw new PageEnded("switched");
  if (!response.ok) return { ok: false };
  try { const picked = pick(await response.json()); return picked ? { ok: true, ...picked } : { ok: false }; } catch { return { ok: false }; }
}
const parsed = <S extends z.ZodTypeAny, T>(schema: S, take: (body: z.infer<S>) => { value: T; canEdit: boolean }) =>
  (body: unknown) => { const result = schema.safeParse(body); return result.success ? take(result.data) : undefined; };

/** The three setup sources, read with this page's session. Throws PageEnded on a sign-out or an account switch. */
export async function loadGettingStarted(pageSession: string | undefined,
  request: typeof fetch = (input, init) => fetch(input, init), crewOpen = true): Promise<Step[]> {
  const [profile, rates, crew] = await Promise.all([
    read<Profile>("/api/firm-profile", parsed(firmView, body => ({ value: body.profile, canEdit: body.canSave })), request, pageSession),
    read<Rate[]>("/api/v2-backend/price-book", parsed(rateList, body => ({ value: body.rates, canEdit: body.canEdit })), request, pageSession),
    crewOpen ? read<CrewContact[]>("/api/v2-backend/crew", parsed(crewList, body => ({ value: body.crew, canEdit: body.canEdit })), request, pageSession)
      : Promise.resolve<Read<CrewContact[]>>({ ok: true, value: [], canEdit: false }),
  ]);
  return gettingStartedSteps({ profile, rates, crew, crewOpen });
}

const TAGS = { done: ["success", "Done"], missing: ["warning", "To do"], unknown: ["", "Not checked"], later: ["", "Coming soon"] } as const;

export function StepList({ steps }: { steps: Step[] }) {
  return <ol className="work-list" aria-label="Setup steps">{steps.map(step =>
    <li className="work-item" key={step.key} data-testid={`step-${step.key}`} data-state={step.state}>
      <div className="work-text"><strong>{step.title}</strong> <span className={`tag ${TAGS[step.state][0]}`}>{TAGS[step.state][1]}</span>
        <p>{step.detail}</p><p><em>Unlocks:</em> {step.unlocks}</p></div>
      {step.href && <a className={`btn small ${step.state === "missing" && step.editable ? "primary" : ""}`} href={step.href}>{step.action} →</a>}
    </li>)}</ol>;
}

const ENDED = { signed_out: "You are signed out. Reload this page to sign in again.",
  switched: "You signed in to a different account in another tab. Reload this page to see that account's setup." } as const;

export function GettingStarted({ pageSession, crewOpen = true, load: given }: { pageSession: string | undefined;
  /** False in the pilot: /crew stays shut there until CREW-PS lands. */ crewOpen?: boolean;
  load?: (pageSession: string | undefined) => Promise<Step[]> }) {
  const load = React.useMemo(() => given ?? ((session: string | undefined) => loadGettingStarted(session, undefined, crewOpen)), [given, crewOpen]);
  const [steps, setSteps] = React.useState<Step[] | null>(null), [ended, setEnded] = React.useState<PageEnded["reason"] | null>(null);
  const [tries, setTries] = React.useState(0);
  React.useEffect(() => {
    if (ended) return;
    let live = true;
    void load(pageSession).then(next => { if (live) setSteps(next); }, error => {
      if (!live) return;
      setSteps(null);
      if (error instanceof PageEnded) setEnded(error.reason);
      else setSteps([]);
    });
    return () => { live = false; };
  }, [load, pageSession, tries, ended]);
  // Coming back to the tab checks again, so a change made on another screen (or another account) shows here.
  React.useEffect(() => {
    const again = () => { if (document.visibilityState !== "hidden") setTries(count => count + 1); };
    window.addEventListener("focus", again); document.addEventListener("visibilitychange", again);
    return () => { window.removeEventListener("focus", again); document.removeEventListener("visibilitychange", again); };
  }, []);
  const left = steps ? stepsLeft(steps) : 0, unknown = !steps?.length || steps.some(step => step.state === "unknown");
  const readOnly = steps?.some(step => step.state === "missing" && !step.editable);
  return <Card title="Getting started" sub="Set these up once, and Complete Works uses them on every job." id="getting-started">
    {ended ? <div className="card-body" role="alert"><Note tone="warning">{ENDED[ended]}</Note>
      <button type="button" className="btn primary" onClick={() => window.location.reload()}>Reload this page</button></div> : <>
      {!steps && <p className="card-body" role="status">Checking what you have set up…</p>}
      {steps && <div className="card-body" role="status" data-testid="getting-started-summary">
        <Note>{left ? `${left} of ${steps.length} still to do.` : unknown ? "Some steps could not be checked." : readOnly
          ? "This firm can't be changed from this session. Sign in to your own firm as its owner to set it up." : "All set up."}</Note>
        {unknown && <button type="button" className="btn small" onClick={() => setTries(count => count + 1)}>Check again</button>}
      </div>}
      {steps && <StepList steps={steps}/>}
    </>}
    <div className="card-body"><Note>Supplier accounts and your VAT setting will join this list when those screens are added.</Note></div>
  </Card>;
}

export function GettingStartedScreen({ crewOpen = true }: { crewOpen?: boolean } = {}) {
  return <Screen title="Getting started." active="more">{workspace =>
    <Shell workspace={workspace} title="Getting started." subtitle="What Complete Works knows about your firm, and what to add next." active="more">
      <GettingStarted pageSession={workspace.session.pageSession} crewOpen={crewOpen}/>
    </Shell>}
  </Screen>;
}
