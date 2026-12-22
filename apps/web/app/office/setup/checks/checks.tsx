"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useState } from "react";
import { Groups } from "../../groups";
import frame from "../../office.module.css";
import styles from "./checks.module.css";

export type Order = Readonly<{ id: string; jobId: string; reference: string; clientName: string }>;

/** The five screens that belong to one job. This page is their home in the new office. */
export const jobChecks = (jobId: string) => [
  { name: "Order check", line: "Check the evidence bundle for one approval.", href: `/contractor/jobs/${jobId}/bundle-check` },
  { name: "Materials", line: "What moved to and from this job.", href: `/contractor/jobs/${jobId}/materials-issues` },
  { name: "Office signals", line: "Things the office may want to look at.", href: `/contractor/jobs/${jobId}/office-signals` },
  { name: "Possible extras", line: "Work that may be extra.", href: `/contractor/jobs/${jobId}/possible-extras` },
  { name: "Completion", line: "What was seen when the job finished.", href: `/contractor/jobs/${jobId}/completion-observations` },
];

/** The work orders screen's own read; it lists only the orders this person may see. */
export async function loadOrders(read: typeof fetch = fetch): Promise<readonly Order[] | null> {
  try {
    const response = await read("/api/contractor/work-order-imports", { cache: "no-store" });
    if (!response.ok) return null;
    const { orders } = await response.json() as { orders?: Order[] };
    return Array.isArray(orders) ? orders : null;
  } catch { return null; }
}

export function ChecksView({ orders, chosen, onChoose, onRetry }: { orders: readonly Order[] | null | undefined; chosen: string; onChoose: (jobId: string) => void; onRetry: () => void }) {
  return <>
    <p className={styles.backRow}><Link className={styles.back} href="/office/setup" prefetch={false}>‹ Setup</Link></p>
    <h1 className={frame.heading}>Checks on one job</h1>
    {orders === undefined && <p role="status">Getting your jobs…</p>}
    {orders === null && <><p>Your jobs didn&apos;t load. You may not have access to work orders.</p>
      <button type="button" className={`${frame.quiet} ${styles.retry}`} onClick={onRetry}>Try again</button></>}
    {orders?.length === 0 && <p>No jobs yet. <Link href="/contractor/work-orders" prefetch={false}>Import a work order</Link></p>}
    {!!orders?.length && <>
      <label className={styles.choose}>Which job?
        <select value={chosen} onChange={event => onChoose(event.target.value)}>
          <option value="">Choose a job</option>
          {orders.map(order => <option key={order.id} value={order.jobId}>{order.reference} · {order.clientName}</option>)}
        </select>
      </label>
      {orders.length >= 200 && <p>Showing the latest 200 orders.</p>}
      {chosen && <Groups groups={[{ title: "Checks", rows: jobChecks(chosen) }]}/>}
    </>}
  </>;
}

export function Checks() {
  const [orders, setOrders] = useState<readonly Order[] | null>(), [chosen, setChosen] = useState("");
  const load = useCallback(() => { setOrders(undefined); void loadOrders().then(setOrders); }, []);
  useEffect(() => { load(); }, [load]);
  return <ChecksView orders={orders} chosen={chosen} onChoose={setChosen} onRetry={load}/>;
}
