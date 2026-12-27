"use client";

// CW-33: the two switches for Today's prompts. Kept on this phone, per firm; nothing is sent to anyone either way.
import { useEffect, useState } from "react";
import { Card, Head, Screen, Shell, type Workspace } from "./designed-ui";
import { guideScope } from "./guide-state";
import { DEFAULT_PREFS, readPrefs, writePrefs, type NudgePrefs } from "./nudges";

const SWITCHES: [keyof NudgePrefs, string, string][] = [
  ["daily", "End-of-day check", "From 6pm, if a job on site has nothing added today: “Anything to add for today?”"],
  ["friday", "Friday update reminder", "From 3pm on Friday, if this week's update for a job on site isn't sent yet."],
];

export function Reminders({ workspace }: { workspace: Workspace }) {
  const scope = guideScope(workspace);
  const [prefs, setPrefs] = useState<NudgePrefs>(DEFAULT_PREFS);
  useEffect(() => { setPrefs(readPrefs(scope)); }, [scope]);
  const flip = (key: keyof NudgePrefs) => { const next = { ...prefs, [key]: !prefs[key] }; setPrefs(next); writePrefs(scope, next); };
  return <Shell workspace={workspace} title="Reminders" subtitle="Two prompts on Today, for you only." active="more">
    <Head kicker="REMINDERS" title="Your reminders" text="They show on Today, at most one a day. Nothing is sent to your customers."/>
    <Card title="On Today">
      <div className="work-list" data-testid="reminder-switches">{SWITCHES.map(([key, label, help]) =>
        <label key={key} className="work-item checkrow" style={{ minHeight: 48, alignItems: "center", gap: 12 }}>
          <input type="checkbox" role="switch" aria-label={label} checked={prefs[key]} onChange={() => flip(key)} style={{ width: 24, height: 24 }}/>
          <span className="work-text"><strong>{label}</strong><small>{help}</small></span>
        </label>)}</div>
      <p className="helper card-body" style={{ paddingTop: 0 }}>These switches are saved on this phone.</p>
    </Card>
  </Shell>;
}

export function DesignedReminders() { return <Screen title="Reminders" active="more">{workspace => <Reminders workspace={workspace}/>}</Screen>; }
