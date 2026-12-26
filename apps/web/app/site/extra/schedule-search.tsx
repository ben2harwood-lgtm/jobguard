"use client";
import { useEffect, useState } from "react";
import { siteSorItemsV1, siteSorRecentItemsV1, type SiteSorItems } from "@jobguard/core";
import styles from "../../northside/northside.module.css";

async function read(response: Response) {
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(`Request refused (${response.status}). Reload the job before trying again.`);
  return body;
}

/** The schedule of rates for one job. Keyed by job, like the site visit. */
export function ScheduleSearch({ jobId, onSelect, locked = false }: { jobId: string; onSelect: (item: SiteSorItems["items"][number]) => void; locked?: boolean }) {
  const [items, setItems] = useState<SiteSorItems | null>(null), [recent, setRecent] = useState<ReturnType<typeof siteSorRecentItemsV1.parse> | null>(null);
  const [query, setQuery] = useState(""), [error, setError] = useState("");
  useEffect(() => {
    setItems(null);
    if (!query.trim()) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetch(`/api/contractor/jobs/${jobId}/sor-items?q=${encodeURIComponent(query.trim())}`, { cache: "no-store", signal: controller.signal }).then(read).then(body => {
        const parsed = siteSorItemsV1.parse(body);
        if (parsed.jobId !== jobId) throw new Error("Job response mismatch.");
        if (!controller.signal.aborted) setItems(parsed);
      }).catch(() => { if (!controller.signal.aborted) setError("Schedule search could not load."); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [jobId, query]);
  useEffect(() => {
    const controller = new AbortController();
    setRecent(null);
    void fetch(`/api/contractor/jobs/${jobId}/sor-items/recent`, { cache: "no-store", signal: controller.signal }).then(read).then(body => {
      const parsed = siteSorRecentItemsV1.parse(body);
      if (parsed.jobId !== jobId) throw new Error("Job response mismatch.");
      if (!controller.signal.aborted) setRecent(parsed);
    }).catch(() => { /* Recents are optional; search remains available. */ });
    return () => controller.abort();
  }, [jobId]);
  const shownItems = query.trim() ? items?.items : recent?.items;
  return <>
    {error && <p role="alert">{error}</p>}
    <div className={styles.row}><label htmlFor="sor-search">Search schedule of rates</label><input id="sor-search" maxLength={80} value={query} onChange={e => setQuery(e.target.value)} /></div>
    {!query.trim() && !!recent?.items.length && <h3>Recent items</h3>}
    {shownItems && <ul>{shownItems.map(item => <li key={item.code}><button disabled={locked} onClick={() => onSelect(item)}>{item.code}: {item.description} ({item.unit})</button></li>)}</ul>}
    {!!query.trim() && items && <>{items.items.length === 0 && <p>No matching items.</p>}{items.truncated && <p>More results available. Narrow your search.</p>}</>}
  </>;
}
