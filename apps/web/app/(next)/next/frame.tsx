"use client";

import Link from "next/link";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { MessagesEntry, SearchEntry, SettingsPanel, StateScreen, useWorkspace, type Workspace } from "../../(designed)/designed-ui";
import styles from "./frame.module.css";

export type Tab = "today" | "jobs" | "money";
const TABS: readonly [Tab, string][] = [["today", "Today"], ["jobs", "Jobs"], ["money", "Money"]];
/** Say it opens today's new-job capture. No new capture code (DB-C1). */
export const SAY_IT_HREF = "/jobs/new";

export const firmName = (workspace: Workspace) => workspace.session.tenants.find(tenant => tenant.id === workspace.tenantId)?.name ?? "";
export const initials = (name: string) => name.split(/\s+/u).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join("");

const Microphone = () => <svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>;
const Magnifier = () => <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/></svg>;

function Tabs({ active, className }: { active: Tab | undefined; className: string | undefined }) {
  return <nav className={className} aria-label="Main">{TABS.map(([id, label]) =>
    <Link key={id} href={`/next/${id}`} className={styles.tab} aria-current={active === id ? "page" : undefined}>{label}</Link>)}</nav>;
}

/**
 * The new frame: date, Find anything and Your firm at the top; Today, Jobs, Money and the round Say it button at the
 * bottom of a phone, or in the header on a wide screen. Signed out and "another tab signed in" stay as today's screens.
 */
export type Back = { href: string; label: string };
/** Today's own panels, opened over the new screens. */
export type Open = { messages: () => void; settings: () => void; retry: () => void };

/** A page's own heading, for a page whose words depend on what it reads. */
export const Heading = ({ children }: { children: ReactNode }) => <h1 tabIndex={-1} className={styles.heading}>{children}</h1>;

export function Frame({ active, heading, back, children }: { active?: Tab; heading?: string; back?: Back; children: (workspace: Workspace, open: Open) => ReactNode }) {
  const [load, retry] = useWorkspace();
  const [panel, setPanel] = useState<"search" | "messages" | "settings" | null>(null);
  const [sentFocus, setSentFocus] = useState<string | null>(null);
  const [date, setDate] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  // "See it in Sent" links with ?panel=sent&document=<id>, as on today's screens.
  useEffect(() => {
    const query = new URLSearchParams(window.location?.search ?? "");
    if (query.get("panel") === "sent") { setSentFocus(query.get("document")); setPanel("messages"); }
  }, []);
  useEffect(() => { setDate(new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }).replace(",", "")); }, []);
  useEffect(() => { if (retried.current && load.state !== "loading") { retried.current = false; (title.current ?? document.querySelector<HTMLElement>("#main h1"))?.focus(); } }, [load.state]);

  if (load.state === "signed-out" || load.state === "changed")
    return <div className="jgd"><StateScreen load={load} retry={retry} title="Your jobs" active="today"/></div>;

  const workspace = load.state === "ready" ? load.workspace : null;
  const failed = load.state === "error";
  const firm = workspace ? initials(firmName(workspace)) : "";
  const again = () => { retried.current = true; retry(); };
  // Inner pages: the way back takes the date's place on a phone, and sits above the heading on a wide screen.
  const backLink = (className: string | undefined) => back && <Link href={back.href} className={className}>‹ {back.label}</Link>;
  return <div className={styles.app}>
    <a className={styles.skip} href="#main">Skip to content</a>
    <header className={styles.header}>
      <span className={styles.brand}>Complete Works</span>
      {back ? backLink(styles.backTop) : <span className={styles.date}>{date}</span>}
      <Tabs active={active} className={styles.topTabs}/>
      <span className={styles.space}/>
      <button type="button" className={styles.search} aria-label="Find anything" onClick={() => setPanel("search")}><Magnifier/><span className={styles.searchWords}>Find anything</span></button>
      <Link href={SAY_IT_HREF} className={styles.topSay}><Microphone/>Say it</Link>
      <Link href="/next/firm" className={styles.firm} aria-label={firm ? `Your firm, ${firm}` : "Your firm"}>{firm || "…"}</Link>
    </header>
    <main id="main" className={styles.main} data-testid={active ? `next-${active}` : "next-firm"}>
      {backLink(styles.backMain)}
      {active === "today" && <p className={styles.dateMain}>{date}</p>}
      {(heading !== undefined || !workspace) && <h1 ref={title} tabIndex={-1} className={styles.heading}>{failed ? "Your jobs didn’t load." : load.state === "loading" ? "Checking your jobs…" : heading}</h1>}
      {load.state === "loading" && <div className={styles.card} aria-hidden="true"><span className={styles.ghost}/><span className={styles.ghost}/></div>}
      {failed && <div className={styles.card}><p className={styles.words} role="alert">Nothing is lost. Check your signal and try again.</p>
        <button type="button" className={styles.press} onClick={again}>Try again</button></div>}
      {workspace && <Fragment key={workspace.tenantId}>{children(workspace, { messages: () => { setSentFocus(null); setPanel("messages"); }, settings: () => setPanel("settings"), retry: again })}</Fragment>}
    </main>
    <div className={styles.bar} data-testid="next-tabs">
      <Tabs active={active} className={styles.pill}/>
      {/* One yellow thing only: Say it turns dark when the page has its own yellow button. */}
      <Link href={SAY_IT_HREF} className={failed ? `${styles.say} ${styles.sayDark}` : styles.say} aria-label="Say it" data-testid="next-say-it"><Microphone/></Link>
    </div>
    {panel && <div className="jgd">
      {panel === "search" && <SearchEntry workspace={workspace} close={() => setPanel(null)}/>}
      {panel === "messages" && <MessagesEntry workspace={workspace} focus={sentFocus} close={() => setPanel(null)}/>}
      {panel === "settings" && workspace && <SettingsPanel workspace={workspace} close={() => setPanel(null)}/>}
    </div>}
  </div>;
}

export type Row = { id?: string; title: string; text?: string; short?: boolean; href?: string; press?: () => void };

/** Waiting for the jobs: two grey bars, no result it does not have. */
export function Loading() {
  return <><Heading>Checking your jobs…</Heading><div className={styles.card} aria-hidden="true"><span className={styles.ghost}/><span className={styles.ghost}/></div></>;
}

export function JobsFailed({ retry }: { retry: () => void }) {
  return <><Heading>Your jobs didn’t load.</Heading>
    <div className={styles.card}><p className={styles.words} role="alert">Nothing is lost. Check your signal and try again.</p>
      <button type="button" className={styles.press} onClick={retry}>Try again</button></div></>;
}

/** One card of rows; the whole row is the button. A row with no address says so and does nothing. */
export function Rows({ label, rows }: { label: string; rows: readonly Row[] }) {
  return <ul className={`${styles.card} ${styles.rows}`} aria-label={label}>{rows.map(row => {
    const words = <span><strong>{row.title}</strong>{row.text && <small className={row.short ? styles.short : undefined}>{row.text}</small>}</span>;
    const chevron = <span aria-hidden="true" className={styles.chevron}>›</span>;
    return <li key={row.id ?? `${row.title}|${row.href ?? ""}`}>{row.href
      ? <Link href={row.href} className={styles.row}>{words}{chevron}</Link>
      : row.press
        ? <button type="button" className={styles.row} onClick={row.press}>{words}{chevron}</button>
        : <span className={styles.row} aria-disabled="true">{words}</span>}</li>;
  })}</ul>;
}
