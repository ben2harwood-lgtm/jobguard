"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import React, { useEffect, useState, type ReactNode } from "react";
import { officePlaces } from "./places";
import styles from "./office.module.css";

/**
 * The office screens have no sign-in check of their own. This asks the existing contractor work list, whose server
 * check is the one every contractor screen relies on, and reads only the answer's status, never its contents. Only a
 * missing or ended session (or a mode that forbids contractor screens) closes the frame. A role that may not read the
 * work list, or a read that fails, still gets the links: each linked screen does its own check.
 */
export async function officeAccess(read: typeof fetch = fetch): Promise<"open" | "refused"> {
  try {
    const response = await read("/api/contractor/extra-work-list", { cache: "no-store" });
    if (response.status === 401) return "refused";
    if (response.status === 403 && (await response.json() as { code?: string }).code === "MODE_FORBIDDEN") return "refused";
    return "open";
  } catch {
    return "open";
  }
}

const icons: Record<string, string> = {
  Home: "M3 11l9-8 9 8M5 10v10h14V10",
  Extras: "M12 5v14M5 12h14",
  Reports: "M5 20V10M12 20V4M19 20v-7",
  Setup: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4v6M8 14v6",
};
const Icon = ({ path }: { path: string }) => <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>;

export function OfficeFrameView({ access, path, fontClass, children }: { access: "checking" | "open" | "refused"; path: string; fontClass?: string; children: ReactNode }) {
  return <div className={`${styles.frame} ${fontClass ?? ""}`}>
    <div className={styles.side}>
      <p className={styles.product}><span className={styles.mark} aria-hidden="true">✓</span>Complete Works Enterprise</p>
      {access === "open" && <nav aria-label="Office">
        <ul>{officePlaces.map(place => <li key={place.href}>
          <Link className={styles.place} href={place.href} prefetch={false} aria-current={path === place.href ? "page" : undefined}>
            <Icon path={icons[place.label]!}/>{place.label}
          </Link>
        </li>)}</ul>
      </nav>}
    </div>
    <main className={styles.main}>
      {access === "checking" && <p className={styles.under} role="status">Getting your work…</p>}
      {access === "refused" && <>
        <h1 className={styles.heading}>You don&apos;t have access to this.</h1>
        <p className={styles.under}>Your office admin can change that.</p>
        <p><Link className={styles.quiet} href="/admin/contractor" prefetch={false}>Open contractor practice</Link></p>
      </>}
      {access === "open" && children}
    </main>
  </div>;
}

export function OfficeFrame({ children, fontClass }: { children: ReactNode; fontClass: string }) {
  const path = usePathname();
  const [access, setAccess] = useState<"checking" | "open" | "refused">("checking");
  useEffect(() => { void officeAccess().then(setAccess); }, []);
  return <OfficeFrameView access={access} path={path} fontClass={fontClass}>{children}</OfficeFrameView>;
}
