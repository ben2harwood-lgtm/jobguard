"use client";

import { useEffect, useRef, useState } from "react";
import { Card, Head, Screen, Shell } from "../designed-ui";
import styles from "./need-help.module.css";

export const HELP_EMAIL = "hello@completeworkshq.co.uk";
type Noted = "noting" | "noted" | "not-pilot" | "failed";

/** The job the builder came from (More passes ?job=), or none. */
export function helpJob(search: string): string | null {
  const job = new URLSearchParams(search).get("job");
  return job && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(job) ? job : null;
}

/** Counts the tap once per visit (the server keeps it to one an hour per job), then shows how to reach us. */
export function useNoteHelp(): Noted {
  const [noted, setNoted] = useState<Noted>("noting");
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    fetch("/api/pilot/help", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId: helpJob(window.location.search) }) })
      .then(async response => {
        if (!response.ok) { setNoted("failed"); return; }
        const answer = await response.json().catch(() => null) as { pilot?: unknown } | null;
        setNoted(answer?.pilot === true ? "noted" : "not-pilot");
      })
      .catch(() => setNoted("failed"));
  }, []);
  return noted;
}

export function helpLead(noted: Noted): string {
  if (noted === "noted") return "We've noted you need a hand.";
  if (noted === "noting") return "Noting that you need a hand…";
  return "";
}

export function NeedHelpScreen() {
  const noted = useNoteHelp();
  return <Screen title="I need help" active="more">{workspace =>
    <Shell workspace={workspace} title="I need help" subtitle="A real person will get back to you." active="more">
      <Head kicker="HELP" title="I need help" text="Tell us what's stuck and we'll help you through it."/>
      <Card title="Get in touch">
        <div className="card-body">
        <p className={styles.lead} role="status" aria-live="polite">
          {helpLead(noted)}{helpLead(noted) ? " " : ""}Email <a className={styles.mail} href={`mailto:${HELP_EMAIL}`}>{HELP_EMAIL}</a> and we'll get back to you.
        </p>
        <a className={`btn ${styles.back}`} href="/more">Back to More</a>
        </div>
      </Card>
    </Shell>}
  </Screen>;
}
