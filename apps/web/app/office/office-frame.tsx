"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import React, { useEffect, useState, type ReactNode } from "react";
import { officePlaces } from "./places";
import styles from "./office.module.css";

/**
 * The office screens have no sign-in check of their own. This asks the existing contractor work list, whose server
 * check is the one every contractor screen relies on, and reads only the answer's status, never its contents. Only a
 * missing or ended session (signed out) or a mode that forbids contractor screens closes the frame. A role that may not read the
 * work list, or a read that fails, still gets the links: each linked screen does its own check.
 */
export async function officeAccess(read: typeof fetch = fetch): Promise<"open" | "noList" | "signedOut" | "refused"> {
  try {
    const response = await read("/api/contractor/extra-work-list", { cache: "no-store" });
    if (response.status === 401) return "signedOut";
    if (response.status === 403) {
      const { code } = await response.json() as { code?: string };
      if (code === "MODE_FORBIDDEN") return "refused";
      if (code === "PERMISSION_DENIED") return "noList";
    }
    return "open";
  } catch {
    return "open";
  }
}

const icons: Record<string, string> = {
  Home: "M3 11l9-8 9 8M5 10v10h14V10",
  Extras: "M5 6h14M5 12h14M5 18h9",
  Reports: "M5 20V10M12 20V4M19 20v-7",
  Setup: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4v6M8 14v6",
};
const Icon = ({ path }: { path: string }) => <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>;

type Access = "checking" | Awaited<ReturnType<typeof officeAccess>>;

export function OfficeFrameView({ access, path, menu, fontClass, children }: { access: Access; path: string; menu: boolean; fontClass?: string; children: ReactNode }) {
  return <div className={`${styles.frame} ${fontClass ?? ""}`}>
    <div className={styles.side}>
      <p className={styles.product}><span className={styles.mark} aria-hidden="true">✓</span>Complete Works Enterprise</p>
      {(access === "open" || access === "noList") && menu && <nav aria-label="Office">
        <ul>{officePlaces.filter(place => access === "open" || place.label !== "Extras").map(place => <li key={place.href}>
          <Link className={styles.place} href={place.href} prefetch={false} aria-current={path === place.href || (place.label === "Extras" && path.startsWith("/office/extras/")) || (place.href === "/office" && ["/office/supervisor", "/office/surveyor"].includes(path)) ? "page" : undefined}>
            <Icon path={icons[place.label]!}/>{place.label}
          </Link>
        </li>)}</ul>
      </nav>}
    </div>
    <main className={styles.main}>
      {access === "checking" && <p className={styles.under} role="status">Getting your work…</p>}
      {access === "signedOut" && <>
        <h1 className={styles.heading}>You&apos;re signed out.</h1>
        <p className={styles.under}>Sign in to carry on.</p>
        <p><Link className={styles.button} href="/admin/contractor" prefetch={false}>Sign in</Link></p>
      </>}
      {access === "refused" && <>
        <h1 className={styles.heading}>You don&apos;t have access to this.</h1>
        <p className={styles.under}>Your office admin can change that.</p>
      </>}
      {(access === "open" || access === "noList") && <>
        {/* The work orders list searches the whole register itself, so one box is enough there. */}
        {access === "open" && path !== "/office/work-orders" && <form className={styles.search} action="/office/extras" role="search">
          <input type="search" name="q" maxLength={100} required aria-label="Find a work order or code" placeholder="Find a work order or code"/>
        </form>}
        {children}
      </>}
    </main>
  </div>;
}

export function OfficeFrame({ children, menu, fontClass }: { children: ReactNode; menu: boolean; fontClass: string }) {
  const path = usePathname();
  const [access, setAccess] = useState<Access>("checking");
  // The operative's phone is one job, one button: no office menu. Its screens read their own access.
  const phone = path === "/office/phone" || path.startsWith("/office/phone/");
  useEffect(() => { if (!phone) void officeAccess().then(setAccess); }, [phone]);
  if (phone) return <div className={fontClass}>{children}</div>;
  return <OfficeFrameView access={access} path={path} menu={menu} fontClass={fontClass}>{children}</OfficeFrameView>;
}
