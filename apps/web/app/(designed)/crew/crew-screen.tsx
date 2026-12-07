"use client";

import { Card, Empty, Note, Screen, Shell } from "../designed-ui";
import { CrewAddForm, CrewProvider, useCrewContacts } from "./crew-contacts";
import { CrewCostRates } from "./crew-cost-rates";

// V2-C3C-UI: "Your crew". The people who fix, check and do the work, so the work plan and snags can name them.
export function CrewList() {
  const { crew, failed, complete, reload } = useCrewContacts();
  return <Card title="Your crew" sub="The people you can give work to, and who can fix or check a snag." id="crew">
    {/* A failed read stays visible even after a save, because the list then holds only what was just added. */}
    {failed && <div className="card-body" role="alert"><Note tone="warning">Your crew could not load{crew?.length ? ", so only the people you just added are shown" : ""}.</Note>
      <button type="button" className="btn small" onClick={reload}>Try again</button></div>}
    {!complete && !failed && <p className="card-body" role="status">Loading your crew…</p>}
    {complete && crew && !crew.length && <Empty title="No crew yet" text="Add the first person below."/>}
    {!!crew?.length && <div className="card-body crew-panel"><ul className="crew-list" aria-label="Crew">
      {crew.map(contact => <li key={contact.crewId}><strong>{contact.displayName}</strong><span>{contact.trade}</span></li>)}
    </ul></div>}
    <CrewCostRates/>
    <div className="card-body">
      <h3>Add someone</h3>
      <CrewAddForm/>
      <Note>Practice only. Use made-up details: nothing is sent to these numbers or addresses.</Note>
    </div>
  </Card>;
}

export function CrewScreen() {
  return <Screen title="Your crew." active="more">{workspace =>
    <Shell workspace={workspace} title="Your crew." subtitle="Add the people who work with you, then give them tasks on a job's plan." active="more">
      <CrewProvider><CrewList/></CrewProvider>
    </Shell>}
  </Screen>;
}
