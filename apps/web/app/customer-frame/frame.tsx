import * as React from "react";
import type { ReactNode } from "react";
import styles from "./frame.module.css";

export { styles as customerStyles };

/** Design brief 16: the one frame for every page a customer opens. The builder's name (only when the page's
 * own saved read has it), one column, and a small line at the foot. No tabs, no search. */
export function CustomerFrame({ firm, practice = true, testId, children }:
  { firm?: string | null; practice?: boolean | undefined; testId?: string; children: ReactNode }) {
  return <div className={styles.app}>
    <div className={styles.column}>
      {firm && <p className={styles.firm}>{firm}</p>}
      {practice && <p className={styles.practice}>Practice only. Nothing here is real.</p>}
      <main id="main" data-testid={testId}>{children}</main>
      <footer className={styles.foot}>Sent with Complete Works</footer>
    </div>
  </div>;
}

export function Heading({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return <header><h1 className={styles.heading}>{children}</h1>{sub && <p className={styles.sub}>{sub}</p>}</header>;
}

/** Something went wrong, or the customer should read this before pressing anything. */
export function Alert({ children, role = "alert" }: { children: ReactNode; role?: "alert" | "status" }) {
  return <div role={role} className={`${styles.card} ${styles.warn}`}>{children}</div>;
}

/** The last row: what proves which version the customer saw. Kept, never shown first. */
export function Records({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  if (!rows.length) return null;
  return <details className={styles.records}><summary>Details for your records</summary>
    <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </details>;
}
