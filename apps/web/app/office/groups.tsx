import Link from "next/link";
import React from "react";
import frame from "./office.module.css";
import styles from "./groups.module.css";

/** A row opens a screen, or says "Coming" and does nothing. */
export type GroupRow = Readonly<{ name: string; line: string; href?: string; download?: boolean }>;
export type Group = Readonly<{ title: string; rows: readonly GroupRow[] }>;

export function Groups({ groups }: { groups: readonly Group[] }) {
  return <div className={styles.groups}>{groups.map(group => <section key={group.title} aria-label={group.title}>
    <h2>{group.title}</h2>
    <ul className={frame.card}>{group.rows.map(row => {
      const words = <span><strong>{row.name}</strong><span className={frame.line}>{row.line}</span></span>;
      const chevron = <span className={frame.chevron} aria-hidden="true">›</span>;
      return <li key={row.name}>
        {!row.href ? <div className={frame.row}>{words}<span className={styles.coming}>Coming</span></div>
          : row.download ? <a className={frame.row} href={row.href}>{words}{chevron}</a>
          : <Link className={frame.row} href={row.href} prefetch={false}>{words}{chevron}</Link>}
      </li>;
    })}</ul>
  </section>)}</div>;
}
