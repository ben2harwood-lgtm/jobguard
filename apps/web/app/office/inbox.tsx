"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import frame from "./office.module.css";
import styles from "./inbox.module.css";

/** The shape every role home shares (design brief 02): what waits, one open beside it, and the same words for every state. */
export type Loaded<T> = { status: "ready"; data: T } | { status: "signedOut" } | { status: "refused" } | { status: "failed" };

export function useLoaded<T>(load: () => Promise<Loaded<T>>) {
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);
  const latest = useRef(0);
  const retry = useCallback(() => {
    const mine = ++latest.current;
    setLoaded(null);
    void load().then(result => { if (mine === latest.current) setLoaded(result); });
  }, [load]);
  useEffect(() => { retry(); }, [retry]);
  return { loaded, retry };
}

/** Which row is open; the keyboard and screen readers follow the choice to the detail's title. */
export function useOpenRow() {
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { if (open) document.getElementById("detail-title")?.focus(); }, [open]);
  return [open, setOpen] as const;
}

/** Everything that is not a loaded page. Null means the caller has data to show. */
export function NotLoaded({ loaded, onRetry }: { loaded: Loaded<unknown> | null; onRetry: () => void }) {
  if (loaded === null) return <div role="status">
    <h1 className={frame.heading}>Getting your work…</h1>
    <div className={styles.bars} aria-hidden="true"><span/><span/><span/></div>
  </div>;
  if (loaded.status === "signedOut") return <>
    <h1 className={frame.heading}>You&apos;re signed out.</h1>
    <p className={frame.under}>Sign in to carry on.</p>
    <p><Link className={frame.button} href="/admin/contractor" prefetch={false}>Sign in</Link></p>
  </>;
  if (loaded.status === "refused") return <>
    <h1 className={frame.heading}>You don&apos;t have access to this.</h1>
    <p className={frame.under}>Your office admin can change that.</p>
  </>;
  if (loaded.status === "failed") return <>
    <h1 className={frame.heading}>Your work didn&apos;t load.</h1>
    <p className={frame.under}>Nothing has changed or been lost.</p>
    <button type="button" className={styles.main} onClick={onRetry}>Try again</button>
  </>;
  return null;
}

export function WrongHome({ who }: { who: string }) {
  return <>
    <h1 className={frame.heading}>This home is for {who}.</h1>
    <p><Link className={frame.quiet} href="/office" prefetch={false}>Go to Home</Link></p>
  </>;
}

export function PartLoaded({ onRetry }: { onRetry: () => void }) {
  return <p className={styles.warning}>Some extras couldn&apos;t be loaded, so there may be more.{" "}
    <button type="button" className={styles.retry} onClick={onRetry}>Try again</button></p>;
}

export function NothingWaiting() {
  return <div className={styles.empty}>
    <span className={styles.tick} aria-hidden="true">✓</span>
    <h1 className={frame.heading}>Nothing is waiting on you.</h1>
    <p className={frame.under}>New extras show up here as soon as they need you.</p>
    <Link className={frame.quiet} href="/office/extras" prefetch={false}>See all extras</Link>
  </div>;
}

export function AlsoWaiting({ lines }: { lines: readonly string[] }) {
  if (!lines.length) return null;
  return <section aria-label="Also waiting">
    <h2 className={styles.section}>Also waiting</h2>
    <ul className={frame.card}>{lines.map(line => <li key={line}>
      <Link className={frame.row} href="/approvals/extras" prefetch={false}><strong>{line}</strong><span className={frame.chevron} aria-hidden="true">›</span></Link>
    </li>)}</ul>
  </section>;
}

export type Row = Readonly<{ id: string; title: string; line: string; side?: string | null }>;

/** On a phone the list is one page and the open row the next; wider screens show both, the first row already open. */
export function ListAndDetail({ rows, open, onOpen, label, back, head, partial, others, detail }: {
  rows: readonly Row[]; open: string | null; onOpen: (id: string | null) => void; label: string; back: string;
  head: ReactNode; partial?: ReactNode; others?: ReactNode; detail: (id: string) => ReactNode;
}) {
  const selected = rows.find(row => row.id === open) ?? rows[0]!;
  const opened = open !== null && selected.id === open;
  return <div data-opened={opened || undefined} className={styles.home}>
    <div className={styles.listHead}>{head}</div>
    {partial}
    <div className={styles.split}>
      <ul className={`${frame.card} ${styles.list}`} aria-label={label}>
        {rows.map(row => <li key={row.id}>
          <button type="button" className={styles.pick} aria-current={row.id === selected.id ? "true" : undefined} onClick={() => onOpen(row.id)}>
            <span><strong>{row.title}</strong><span className={frame.line}>{row.line}</span></span>
            {row.side && <span className={styles.side}>{row.side}</span>}
          </button>
        </li>)}
      </ul>
      <section className={styles.detail} aria-labelledby="detail-title">
        <button type="button" className={styles.back} onClick={() => onOpen(null)}>‹ {back}</button>
        <React.Fragment key={selected.id}>{detail(selected.id)}</React.Fragment>
      </section>
    </div>
    <div className={styles.others}>{others}</div>
  </div>;
}

export function DetailTitle({ title, side }: { title: string; side?: string | null }) {
  return <div className={styles.title}><h2 tabIndex={-1} id="detail-title">{title}</h2>{side && <span className={styles.side}>{side}</span>}</div>;
}

export function MainLink({ href, children }: { href: string; children: ReactNode }) {
  return <div className={styles.actions}><Link className={styles.main} href={href} prefetch={false}>{children}</Link></div>;
}
