"use client";

// CW-33: at most one gentle prompt on Today, for the builder only. Nothing here sends anything or goes to a customer.
import { useEffect, useState } from "react";
import { z } from "zod";
import { dismissToday, londonClock, londonMonday, loggedOn, nudgeWindow, readDismissed, readPrefs, type NudgeKind } from "./nudges";

type LiveJob = { id: string; title: string };
type Found = { kind: NudgeKind; job: LiveJob } | null;
/** A few live jobs is plenty to find one to prompt about; each costs one read. */
const MAX_JOBS = 5;
// The update endpoint always supplies snapshot, and every snapshot supplies sentAt (null until sent).
const fridayResponseV1 = z.object({ snapshot: z.object({ sentAt: z.iso.datetime({ offset: true }).nullable() }).nullable() });

async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("UNAVAILABLE");
  return response.json();
}

/** The first live job the prompt applies to. A read that fails never prompts about that job. */
export async function findNudge(kind: NudgeKind, jobs: readonly LiveJob[], now: Date, signal: AbortSignal): Promise<Found> {
  const week = londonMonday(now), day = londonClock(now).day;
  for (const job of jobs.slice(0, MAX_JOBS)) {
    const base = `/api/jobs/${encodeURIComponent(job.id)}/friday-update`;
    try {
      if (kind === "friday") {
        const body = fridayResponseV1.parse(await readJson(`${base}?week=${week}`, signal));
        if (!body.snapshot?.sentAt) return { kind, job };
      } else {
        const body = await readJson(`${base}/diary?week=${week}`, signal) as { entries?: { receivedAt?: unknown }[] };
        if (!Array.isArray(body.entries)) continue;
        if (!loggedOn(day, body.entries.map(entry => String(entry.receivedAt ?? "")))) return { kind, job };
      }
    } catch (error) { if ((error as Error).name === "AbortError") return null; }
  }
  return null;
}

export function NudgeCard({ scope, jobs, now = () => new Date() }: { scope: string | null; jobs: readonly LiveJob[] | null; now?: () => Date }) {
  const [found, setFound] = useState<Found>(null);
  const [hidden, setHidden] = useState(false);
  const key = (jobs ?? []).map(job => job.id).join(",");
  useEffect(() => {
    if (!scope || !jobs?.length) { setFound(null); return; }
    const at = now(), kind = nudgeWindow(at, readPrefs(scope), readDismissed(scope));
    if (!kind) { setFound(null); return; }
    const controller = new AbortController();
    void findNudge(kind, jobs, at, controller.signal).then(result => { if (!controller.signal.aborted) setFound(result); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the jobs' ids stand for the list; `now` is a test seam.
  }, [scope, key]);
  if (!found || hidden) return null;
  const friday = found.kind === "friday";
  return <section className="rr-glass nudge-card" data-testid="nudge-card" data-kind={found.kind} aria-label="Reminder" style={{ padding: 16, display: "grid", gap: 8 }}>
    <h2 style={{ margin: 0, fontSize: 18 }}>{friday ? "This week's update is ready to check" : "Anything to add for today?"}</h2>
    <p style={{ margin: 0 }}>{friday ? `${found.job.title}: check it and send it when you're happy. Nothing goes until you press Send.` : `${found.job.title}: extras, photos or a note. Nothing is sent to the customer.`}</p>
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px", alignItems: "center" }}>
      <button type="button" className="rr-text-button" data-testid="nudge-dismiss" style={{ minHeight: 48 }} onClick={() => { dismissToday(scope, now()); setHidden(true); }}>Not today</button>
      <a href="/reminders" style={{ minHeight: 48, display: "inline-flex", alignItems: "center" }}>Reminder settings</a>
    </div>
    <a className="rr-button" data-testid="nudge-open" href={friday ? `/jobs/${found.job.id}/friday-update` : `/jobs/${found.job.id}/work`} style={{ minHeight: 48, justifyContent: "center", textAlign: "center", whiteSpace: "normal", overflowWrap: "anywhere", minWidth: 0 }}>{friday ? "Check this week's update" : `Add to ${found.job.title}`}</a>
  </section>;
}
