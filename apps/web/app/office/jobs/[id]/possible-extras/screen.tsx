"use client";
import Link from "next/link";
import React, { useState } from "react";
import { usePossibleExtras, type Choice, type Detail, type ScopeLine, type Selection } from "../../../../ui/possible-extras";
import office from "../../../office.module.css";
import styles from "./screen.module.css";

export const found: Record<Detail["rule"], string> = {
  a: "Work outside the order", b: "Materials above the order", c: "A visit longer than planned", d: "An end-of-job answer to check",
};
export const outcomes: Record<string, string> = {
  created: "Recorded as an extra, with no price yet.",
  coalesced: "Joined to an extra you already had.",
  dismissed: "Recorded as not an extra.",
};
export const when = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? iso
  : date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" }); };
const plain = (value: string) => value.replace(/[_-]+/gu, " ");
type Items = Awaited<ReturnType<ReturnType<typeof usePossibleExtras>["searchWork"]>>;

/** One possible extra: what was found, the two equal answers, and everything recorded folded away (design brief 17). */
export function OfficeExtraDetail({ detail, choices, lines = [], busy, ambiguous, resolve, searchWork, start }: {
  detail: Detail; choices: Choice[]; lines?: ScopeLine[]; busy: boolean; ambiguous: boolean;
  resolve?: (action: "confirm" | "dismiss", reason: string, selection: Selection) => void;
  searchWork?: (query: string) => Promise<Items>; start?: "yes" | "no";
}) {
  const [answer, setAnswer] = useState<"yes" | "no" | null>(start ?? null);
  const [reason, setReason] = useState(""), [existing, setExisting] = useState(""), [scope, setScope] = useState(""), [work, setWork] = useState("");
  const [query, setQuery] = useState(""), [items, setItems] = useState<Items>([]), [searching, setSearching] = useState(false), [searchError, setSearchError] = useState("");
  const needsWork = detail.rule === "c" || detail.rule === "d";
  // The same hold as today's screen: no confirming without the choice the server needs.
  const held = (needsWork && !work) || (ambiguous && !choices.length && !(detail.rule === "b" && lines.length));
  const selection: Selection = { ...(existing ? { existingExtraId: existing } : {}), ...(scope ? { excessScopeItemId: scope } : {}), ...(work ? { confirmedWorkIdentity: work } : {}) };
  async function search() {
    if (!searchWork || searching || busy) return;
    setSearching(true); setWork(""); setItems([]); setSearchError("");
    try { const matches = await searchWork(query.trim()); setItems(matches); if (!matches.length) setSearchError("No work matched that. Try other words."); }
    catch { setSearchError("The work list isn't available to you for this job. You can still say it isn't an extra."); }
    finally { setSearching(false); }
  }
  return <section className={styles.detail} aria-label="Possible extra detail">
    <h2>{found[detail.rule]}</h2>
    <p className={styles.quiet}>Found {when(detail.surfacedAt)}, from {[...new Set(detail.citations.map(citation => plain(citation.kind)))].join(" and ") || "the job record"}.</p>
    {detail.resolution ? <p role="status" className={styles.done}>{outcomes[detail.resolution] ?? `Recorded: ${detail.resolution}.`}{detail.reason ? ` Why: ${detail.reason}` : ""}</p>
      : !resolve ? null : <>
        <p>This records an extra with no price. It doesn’t approve the work.</p>
        <div className={styles.answers}>
          <button type="button" className={styles.answer} aria-pressed={answer === "yes"} disabled={busy} onClick={() => setAnswer("yes")}>It’s an extra</button>
          <button type="button" className={styles.answer} aria-pressed={answer === "no"} disabled={busy} onClick={() => setAnswer("no")}>It isn’t</button>
        </div>
        {answer === "yes" && <div className={styles.step}>
          {needsWork && <fieldset><legend>Which work is it?</legend>
            <label>Search the work list<input value={query} disabled={busy || searching} onChange={event => { setQuery(event.target.value); setWork(""); setItems([]); }}/></label>
            <button type="button" className={styles.small} disabled={busy || searching || !query.trim() || !searchWork} onClick={() => void search()}>Search</button>
            {items.length > 0 && <label>Work<select value={work} disabled={busy} onChange={event => setWork(event.target.value)}>
              <option value="">Choose one</option>{items.map(item => <option key={item.code} value={item.code}>{item.description} ({item.unit}) · {item.code}</option>)}
            </select></label>}
            {searchError && <p role="alert">{searchError}</p>}
          </fieldset>}
          {detail.rule === "b" && lines.length > 0 && <label>Which line of the order was passed?<select value={scope} disabled={busy} onChange={event => setScope(event.target.value)}>
            <option value="">Find the matching line</option>{lines.map(line => <option key={line.scopeItemId} value={line.scopeItemId}>{line.description} · {line.sorCode}</option>)}
          </select></label>}
          {choices.length > 0 && <label>Is it part of one you already have?<select value={existing} disabled={busy} onChange={event => setExisting(event.target.value)}>
            <option value="">Check for an exact match</option>{choices.map(choice => <option key={choice.extraId} value={choice.extraId}>{choice.description}</option>)}
          </select></label>}
          {held ? <p>This can’t be confirmed yet: choose {needsWork ? "the work" : "a matching extra"} first. You can still say it isn’t an extra.</p> : <>
            {ambiguous && <p>More than one could match. Choose the extra or the line, then confirm.</p>}
            <button type="button" className={styles.confirm} disabled={busy || searching || (ambiguous && !existing && !scope)} onClick={() => resolve("confirm", "", selection)}>Yes, record it as an extra</button>
          </>}
        </div>}
        {answer === "no" && <div className={styles.step}>
          <label>Why not?<textarea value={reason} maxLength={2000} disabled={busy} onChange={event => setReason(event.target.value)}/></label>
          <button type="button" className={styles.confirm} disabled={busy || !reason.trim()} onClick={() => resolve("dismiss", reason, {})}>Save</button>
        </div>}
      </>}
    <details className={styles.everything}><summary>Everything recorded</summary>
      <p>Rule {detail.ruleVersion}. Found {detail.surfacedAt}.</p>
      <ul>{detail.citations.map((citation, index) => <li key={index}>{plain(citation.kind)} · source <code>{citation.sourceId}</code>
        {citation.evidenceId && <> · evidence <code>{citation.evidenceId}</code></>}
        {citation.objectVersion && <> · file version {citation.objectVersion}</>}
        <p>SHA-256 <code>{citation.sha256}</code></p>
        <pre>{JSON.stringify(citation.locator, null, 2)}</pre>
      </li>)}</ul>
    </details>
  </section>;
}

export function OfficePossibleExtras({ jobId, canFinish }: { jobId: string; canFinish: boolean }) {
  const { lane, detail, choices, lines, busy, uncertain, ambiguous, error, outcome, load, resolve, searchWork, close } = usePossibleExtras(jobId);
  // The open one may have been answered since the list was read, so its newer record wins.
  const items = lane?.items.map(item => detail?.id === item.id ? { ...item, resolution: detail.resolution } : item) ?? [];
  const waiting = items.filter(item => !item.resolution).length;
  const count = `${waiting}${lane?.nextCursor ? " or more" : ""}`;
  const heading = !lane ? "Possible extras." : waiting === 0 ? "Nothing to look at." : waiting === 1 && !lane.nextCursor ? "1 possible extra to look at."
    : `${count} possible extras to look at.`;
  return <div className={detail ? styles.opened : undefined}>
    <p><Link className={styles.back} href="/contractor/work-orders" prefetch={false}>‹ Work orders</Link></p>
    <h1 className={`${office.heading} ${styles.lead}`}>{heading}</h1>
    <p className={office.under}>Practice. Nothing here is sent or charged.</p>
    {busy && !lane && !detail && <p role="status">Getting them…</p>}
    {error === "EXTRA_FORBIDDEN" ? <p role="alert">Only a supervisor can see this list. Surveyors and commercial managers can open a link to one.</p>
      : outcome === "unknown" ? <p role="alert">We couldn’t tell if that saved. Check before you press again.</p>
      : outcome === "refused" ? <p role="alert">That wasn’t accepted. Check what’s recorded before you try again.</p>
      : error ? <p role="alert">This didn’t load. Nothing has changed.</p> : null}
    {outcome === "recorded" && <p role="status">Saved.</p>}
    <div className={styles.columns}>
      <div className={styles.list}>
        {items.length > 0 && <ul className={office.card} aria-label="Possible extras">{items.map(item => <li key={item.id}>
          <button type="button" className={styles.row} aria-current={detail?.id === item.id ? "true" : undefined} disabled={busy} onClick={() => void load(undefined, item.id)}>
            <span><strong>{found[item.rule]}</strong><span>{when(item.surfacedAt)} · {item.resolution ? outcomes[item.resolution] ?? item.resolution : "Waiting for you"}</span></span>
            <span aria-hidden="true">›</span>
          </button>
        </li>)}</ul>}
        {lane?.nextCursor && <button type="button" className={styles.small} disabled={busy} onClick={() => void load(lane.nextCursor!)}>Next page</button>}
        {(!detail && error !== "EXTRA_FORBIDDEN") && <button type="button" className={styles.small} disabled={busy} onClick={() => void load()}>{lane ? "Check for new ones" : "Try again"}</button>}
        {canFinish && <p><Link className={styles.back} href={`/contractor/jobs/${jobId}/possible-extras`} prefetch={false}>Finish this job ›</Link></p>}
      </div>
      {detail && <div>
        <button type="button" className={styles.all} onClick={() => { close(); if (!lane) void load(); }}>‹ All possible extras</button>
        <OfficeExtraDetail key={detail.id} detail={detail} choices={choices} lines={lines} busy={busy} ambiguous={ambiguous} searchWork={searchWork}
          {...(!uncertain ? { resolve: (action, reason, selection) => void resolve(action, reason, selection) } : {})}/>
        {(uncertain || error) && <button type="button" className={styles.small} disabled={busy} onClick={() => void load(undefined, detail.id)}>Check what was recorded</button>}
      </div>}
    </div>
  </div>;
}
