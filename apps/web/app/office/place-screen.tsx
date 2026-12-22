import React from "react";
import Link from "next/link";
import { officePlaces, type OfficePlace } from "./places";
import styles from "./office.module.css";

export function PlaceScreen({ label }: { label: OfficePlace["label"] }) {
  const place = officePlaces.find(candidate => candidate.label === label)!;
  return <>
    <h1 className={styles.heading}>{place.label}</h1>
    <p className={styles.under}>{place.coming} For now, use these.</p>
    <ul className={styles.card}>
      {place.links.map(link => <li key={link.href}>
        <Link className={styles.row} href={link.href} prefetch={false}>
          <span><strong>{link.title}</strong><span className={styles.line}>{link.line}</span></span>
          <span className={styles.chevron} aria-hidden="true">›</span>
        </Link>
      </li>)}
    </ul>
  </>;
}
