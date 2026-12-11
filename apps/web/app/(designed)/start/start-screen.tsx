"use client";

import * as React from "react";
import { Card, Note, Screen, Shell } from "../designed-ui";
import { gettingStartedSteps, stepsLeft, type CrewContact, type Profile, type Rate, type Read, type Step } from "./steps";

// V2-DF-17 (Q148): "Getting started". Reads the firm's details, prices and crew that other screens already save, and
// links to each. It writes nothing.
async function read<T>(path: string, pick: (body: unknown) => T | undefined, request: typeof fetch): Promise<Read<T>> {
  try {
    const response = await request(path, { cache: "no-store" });
    if (!response.ok) return { ok: false };
    const value = pick(await response.json());
    return value === undefined ? { ok: false } : { ok: true, value };
  } catch { return { ok: false }; }
}
const list = <T,>(key: string) => (body: unknown) => {
  const value = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(value) ? value as T[] : undefined;
};

export async function loadGettingStarted(request: typeof fetch = (input, init) => fetch(input, init)): Promise<Step[]> {
  const [profile, rates, crew] = await Promise.all([
    read<Profile>("/api/firm-profile", body => body === null || typeof body === "object" ? body as Profile : undefined, request),
    read<Rate[]>("/api/v2-backend/price-book", list<Rate>("rates"), request),
    read<CrewContact[]>("/api/v2-backend/crew", list<CrewContact>("crew"), request),
  ]);
  return gettingStartedSteps({ profile, rates, crew });
}

const TAGS = { done: ["success", "Done"], missing: ["warning", "To do"], unknown: ["", "Not checked"] } as const;

export function StepList({ steps }: { steps: Step[] }) {
  return <ol className="work-list" aria-label="Setup steps">{steps.map(step =>
    <li className="work-item" key={step.key} data-testid={`step-${step.key}`} data-state={step.state}>
      <div className="work-text"><strong>{step.title}</strong> <span className={`tag ${TAGS[step.state][0]}`}>{TAGS[step.state][1]}</span>
        <p>{step.detail}</p><p><em>Unlocks:</em> {step.unlocks}</p></div>
      <a className={`btn small ${step.state === "missing" ? "primary" : ""}`} href={step.href}>{step.action} →</a>
    </li>)}</ol>;
}

export function GettingStarted({ load = loadGettingStarted }: { load?: () => Promise<Step[]> }) {
  const [steps, setSteps] = React.useState<Step[] | null>(null);
  const [tries, setTries] = React.useState(0);
  React.useEffect(() => { let live = true; setSteps(null); void load().then(next => { if (live) setSteps(next); }); return () => { live = false; }; }, [load, tries]);
  const left = steps ? stepsLeft(steps) : 0, unknown = steps?.some(step => step.state === "unknown");
  return <Card title="Getting started" sub="Set these up once, and JobGuard uses them on every job." id="getting-started">
    {!steps && <p className="card-body" role="status">Checking what you have set up…</p>}
    {steps && <div className="card-body" role="status" data-testid="getting-started-summary">
      <Note>{left ? `${left} of ${steps.length} still to do.` : unknown ? "Some steps could not be checked." : "All set up."}</Note>
      {unknown && <button type="button" className="btn small" onClick={() => setTries(count => count + 1)}>Check again</button>}
    </div>}
    {steps && <StepList steps={steps}/>}
    <div className="card-body"><Note>Supplier accounts and your VAT setting will join this list when those screens are added.</Note></div>
  </Card>;
}

export function GettingStartedScreen() {
  return <Screen title="Getting started." active="more">{workspace =>
    <Shell workspace={workspace} title="Getting started." subtitle="What JobGuard knows about your firm, and what to add next." active="more">
      <GettingStarted/>
    </Shell>}
  </Screen>;
}
