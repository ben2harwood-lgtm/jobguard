"use client";

import { useState } from "react";
import { Card, Empty, Note, Screen, Shell } from "../designed-ui";
import { AvailabilityEditor, availabilitySummary } from "./crew-availability";
import { CrewAddForm, CrewProvider, useCrewContacts } from "./crew-contacts";
import { CrewCostRates } from "./crew-cost-rates";
import { CrewImport } from "./crew-import";

// The calendar date in London, as the plan's days are.
const londonToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

// V2-C3C-UI: "Your crew". The people who fix, check and do the work, so the work plan and snags can name them.
// DF-3: each person's working days and days off, and adding the crew from a pasted or CSV list.
export function CrewList({ pageSession }: { pageSession?: string | undefined } = {}) {
  const { crew, availability, failed, complete, reload } = useCrewContacts();
  const [editing, setEditing] = useState<string | null>(null);
  const today = londonToday();
  return <Card title="Your crew" sub="The people you can give work to, and who can fix or check a snag." id="crew">
    {/* A failed read stays visible even after a save, because the list then holds only what was just added. */}
    {failed && <div className="card-body" role="alert"><Note tone="warning">Your crew could not load{crew?.length ? ", so only the people you just added are shown" : ""}.</Note>
      <button type="button" className="btn small" onClick={reload}>Try again</button></div>}
    {!complete && !failed && <p className="card-body" role="status">Loading your crew…</p>}
    {complete && crew && !crew.length && <Empty title="No crew yet" text="Add the first person below, or paste your list."/>}
    {!!crew?.length && <div className="card-body crew-panel"><ul className="crew-list" aria-label="Crew">
      {crew.map(contact => {
        const days = availability?.find(row => row.crewId === contact.crewId);
        return <li key={contact.crewId}><strong>{contact.displayName}</strong><span>{contact.trade}</span>
          <span data-testid="crew-days">{availabilitySummary(days, today)}</span>
          {/* Days can be set once the full list (with everyone's days) has loaded, so a revision is never guessed. */}
          {editing === contact.crewId
            ? <AvailabilityEditor contact={contact} availability={days} onDone={() => setEditing(current => current === contact.crewId ? null : current)}/>
            : <button type="button" className="btn small" disabled={!complete} onClick={() => setEditing(contact.crewId)}>
              Working days and days off</button>}
        </li>;
      })}
    </ul></div>}
    <CrewCostRates/>
    <div className="card-body">
      <h3>Add someone</h3>
      <CrewAddForm/>
      <h3>Add your crew from a list</h3>
      <CrewImport pageSession={pageSession}/>
      <Note>Practice only. Use made-up details: nothing is sent to these numbers or addresses.</Note>
    </div>
  </Card>;
}

export function CrewScreen() {
  return <Screen title="Your crew." active="more">{workspace =>
    <Shell workspace={workspace} title="Your crew." subtitle="Add the people who work with you, then give them tasks on a job's plan." active="more">
      <CrewProvider pageSession={workspace.session.pageSession}><CrewList pageSession={workspace.session.pageSession}/></CrewProvider>
    </Shell>}
  </Screen>;
}
