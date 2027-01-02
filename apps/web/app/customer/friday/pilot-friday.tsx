"use client";
// CW-47 Friday update send: the page a real pilot customer sees when they open the update link in their builder's
// email. Firm first, then the job, the week, and the two lists exactly as the builder sent them. Read only: no
// buttons, no money, no ids, no practice or sign-in wording.
import { useEffect, useState } from "react";
import styles from "../quote/pilot-quote.module.css";
import { EXPIRED } from "../quote/pilot-quote";

export type PilotFridayView = { friday: null | { version: "pilot-customer-friday.v1"; jobTitle: string; firmName: string | null; week: string;
  sentAt: string; thisWeek: string[]; nextWeek: string[] } };

const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(iso));
const empty = { thisWeek: "No work this week.", nextWeek: "Nothing planned for next week yet." };

/** Outside review BA13-5: only a refusal means the link has ended; an outage or a dropped connection asks for a reload. */
export const FRIDAY_READ_FAILED = "We couldn't load this update just now. Check your connection, then reload this page.";
export function pilotFridayReadProblem(status: number | null): string {
  return status !== null && [401, 403, 404, 409].includes(status) ? EXPIRED : FRIDAY_READ_FAILED;
}

export default function PilotCustomerFriday() {
  const [view, setView] = useState<PilotFridayView>(), [problem, setProblem] = useState<string>();
  useEffect(() => {
    const jobId = new URLSearchParams(window.location.search).get("job");
    fetch("/api/customer-portal/friday", { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ version: "customer-friday-read.v1", jobId }) })
      .then(async response => {
        if (!response.ok) throw Object.assign(new Error(), { status: response.status });
        setView(await response.json() as PilotFridayView);
      })
      .catch((error: { status?: number }) => setProblem(pilotFridayReadProblem(error?.status ?? null)));
  }, []);
  const f = view?.friday;
  return <main className={styles.page}>
    {!view && <p className={styles.notice} role="status">{problem ?? "Loading…"}</p>}
    {view && !f && <p className={styles.notice} role="status">{EXPIRED}</p>}
    {f && <article className={styles.card}>
      <header className={styles.head}>
        {f.firmName && <p className={styles.firm}>{f.firmName}</p>}
        <h1 className={styles.title}>{f.jobTitle || "Your job"}</h1>
        <p className={styles.muted}>Update for the week of {day(f.week)}, sent {day(f.sentAt)}</p>
      </header>
      {(["thisWeek", "nextWeek"] as const).map(key => <section key={key} aria-labelledby={`pf-${key}`}>
        <h2 id={`pf-${key}`} className={styles.h2}>{key === "thisWeek" ? "This week" : "Next week"}</h2>
        {f[key].length ? <ul>{f[key].map((line, index) => <li key={index}>{line}</li>)}</ul> : <p>{empty[key]}</p>}
      </section>)}
      {f.firmName && <p className={styles.muted}>Questions about your job? Reply to the email from {f.firmName}.</p>}
    </article>}
  </main>;
}
