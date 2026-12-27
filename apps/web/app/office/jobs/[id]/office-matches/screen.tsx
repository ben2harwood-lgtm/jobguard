"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useState } from "react";
import frame from "../../../office.module.css";
import styles from "../job-check.module.css";

export type Match = { promptId: string; variationId: string; recordedAt: string };
export type Matches = { items: Match[]; nextCursor: string | null } | "missing" | "problem";

export async function loadMatches(jobId: string, after: string | null, read: typeof fetch = fetch): Promise<Matches> {
  try {
    const response = await read(`/api/contractor/jobs/${encodeURIComponent(jobId)}/office-signals${after ? `?after=${encodeURIComponent(after)}` : ""}`, { cache: "no-store" });
    if (!response.ok) return response.status === 404 ? "missing" : "problem";
    const body = await response.json() as { items?: Match[]; nextCursor?: string | null };
    return Array.isArray(body.items) ? { items: body.items, nextCursor: body.nextCursor ?? null } : "problem";
  } catch { return "problem"; }
}

/** The count is only stated outright when every page has been read. */
export function heading(shown: number, more: boolean) {
  if (more) return `More than ${shown} office notes match a possible extra.`;
  if (!shown) return "No office notes match.";
  return shown === 1 ? "One office note matches a possible extra." : `${shown} office notes match a possible extra.`;
}
export function day(at: string, now = new Date()) {
  const year = (date: Date) => date.toLocaleDateString("en-GB", { year: "numeric", timeZone: "Europe/London" });
  const when = new Date(at);
  return when.toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(year(when) === year(now) ? {} : { year: "numeric" as const }), timeZone: "Europe/London" });
}

export function MatchesView({ jobId, found, onMore, onRetry }: { jobId: string; found: Matches | undefined; onMore: () => void; onRetry: () => void }) {
  const list = typeof found === "object" ? found : null;
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.back} href="/office/setup/checks" prefetch={false}>‹ This job</Link></p>
    <h1 className={frame.heading}>{list ? heading(list.items.length, !!list.nextCursor) : "Office notes that match"}</h1>
    <p className={frame.under}>For information. This adds no fee.</p>
    {found === undefined && <p role="status">Looking…</p>}
    {found === "missing" && <p role="alert" className={styles.problem}>You can&apos;t see the office notes on this job.</p>}
    {found === "problem" && <><p role="alert" className={styles.problem}>That didn&apos;t load.</p>
      <button type="button" className={`${frame.quiet} ${styles.other}`} onClick={onRetry}>Try again</button></>}
    {!!list?.items.length && <ul className={frame.card}>{list.items.map(item => <li key={`${item.promptId}:${item.variationId}`}>
      <Link className={frame.row} href={`/contractor/jobs/${jobId}/possible-extras`} prefetch={false}>
        <span><strong>Office note, {day(item.recordedAt)}</strong><span className={frame.line}>See the possible extra</span></span>
        <span aria-hidden="true" className={frame.chevron}>›</span></Link>
    </li>)}</ul>}
    {list?.nextCursor && <button type="button" className={`${frame.quiet} ${styles.other} ${styles.below}`} onClick={onMore}>Show more</button>}
    {!!list?.items.length && <details className={styles.recorded}><summary>Everything recorded</summary>
      <ul>{list.items.map(item => <li key={`${item.promptId}:${item.variationId}`}>Office entry {item.variationId} · possible extra {item.promptId} · {item.recordedAt}</li>)}</ul></details>}
  </div>;
}

export function OfficeMatches({ jobId }: { jobId: string }) {
  const [found, setFound] = useState<Matches>();
  const load = useCallback(() => { setFound(undefined); void loadMatches(jobId, null).then(setFound); }, [jobId]);
  useEffect(() => { load(); }, [load]);
  async function more() {
    if (typeof found !== "object" || !found.nextCursor) return;
    const next = await loadMatches(jobId, found.nextCursor);
    setFound(typeof next === "object" ? { items: [...found.items, ...next.items], nextCursor: next.nextCursor } : next);
  }
  return <MatchesView jobId={jobId} found={found} onMore={() => void more()} onRetry={load}/>;
}
