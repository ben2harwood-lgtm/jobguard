"use client";
import Link from "next/link";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { workOrderOverviewV1 } from "@jobguard/core";
import { pounds } from "../../lib/pounds";
import frame from "../office.module.css";
import styles from "./screen.module.css";

type Overview = ReturnType<typeof workOrderOverviewV1.parse>;
export type Loaded = Overview | "loading" | "failed" | "refused";
const statusOf = (order: Overview["orders"][number]) => order.status === "cancelled" ? "Cancelled" : order.jobStatus === "live" ? "Live" : order.jobStatus === "completed" ? "Finished" : "Ordered";
const day = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The register read: the latest orders, or those matching a reference or client, 50 to a page. */
export async function loadOrders(q: string, page: number, read: typeof fetch = fetch): Promise<Overview | "failed" | "refused"> {
  try {
    const response = await read(`/api/contractor/work-order-imports?${new URLSearchParams({ q, page: String(page) })}`, { cache: "no-store" });
    if (response.status === 403 || response.status === 404) return "refused";
    return response.ok ? workOrderOverviewV1.parse(await response.json()) : "failed";
  } catch { return "failed"; }
}

export function OrdersView({ loaded, onPage, onRetry, onClear }: { loaded: Loaded; onPage: (page: number) => void; onRetry: () => void; onClear: () => void }) {
  if (loaded === "loading") return <p role="status">Getting your orders…</p>;
  if (loaded === "refused") return <p>Your role can&apos;t see work orders. The office can.</p>;
  if (loaded === "failed") return <><p role="alert">Your orders didn&apos;t load. Nothing has changed.</p>
    <button type="button" className={`${frame.quiet} ${styles.button}`} onClick={onRetry}>Try again</button></>;
  const { orders, register } = loaded, q = register?.q ?? "", page = register?.page ?? 1;
  return <>
    {q && <p role="status" className={styles.note}>{orders.length === 0 && page === 1 ? `No orders match “${q}”.` : `Orders matching “${q}”`} <button type="button" className={styles.link} onClick={onClear}>Show all orders</button></p>}
    {orders.length === 0 ? (q ? null : <p>{page > 1 ? "No more orders." : "No orders yet. Bring in a file to start."}</p>)
      : <div className={`${frame.card} ${styles.list}`}>
        <div className={`${styles.cells} ${styles.titles}`} aria-hidden="true"><span>Order</span><span>Client</span><span>Status</span><span>Issued</span><span>Net</span><span/></div>
        <ul>{orders.map(order => <li key={order.id}><Link className={`${styles.cells} ${styles.order}${order.status === "cancelled" ? ` ${styles.cancelled}` : ""}`} href={`/contractor/work-orders/${order.id}`} prefetch={false}>
          <span className={styles.reference}><strong>{order.reference}</strong>{order.priority !== "routine" && <em>{order.priority === "urgent" ? "Urgent" : "Emergency"}</em>}{order.revision > 1 && <small>Version {order.revision}</small>}</span>
          <span className={styles.client}>{order.clientName}</span>
          <span className={styles.when}><span className={styles.status}>{statusOf(order)}</span><span className={styles.issued}>{day(order.issuedOn)}</span>{order.revision > 1 && <span className={styles.version}>Version {order.revision}</span>}</span>
          <span className={styles.net}>{pounds(order.netTotalPence)}</span>
          <span className={styles.chevron} aria-hidden="true">›</span>
        </Link></li>)}</ul>
      </div>}
    {register && (register.page > 1 || register.more) && <nav aria-label="Order pages" className={styles.pages}>
      <button type="button" className={`${frame.quiet} ${styles.button}`} disabled={register.page === 1} onClick={() => onPage(register.page - 1)}>Newer orders</button>
      <span>Page {register.page}</span>
      <button type="button" className={`${frame.quiet} ${styles.button}`} disabled={!register.more} onClick={() => onPage(register.page + 1)}>Older orders</button>
    </nav>}
    <p className={styles.note}>Residents&apos; contact details are held separately and aren&apos;t shown here.</p>
    <div className={`${frame.card} ${styles.more}`}><Link className={frame.row} href="/contractor/work-orders" prefetch={false}><strong>Bring in a file, and past imports</strong><span aria-hidden="true" className={frame.chevron}>›</span></Link></div>
  </>;
}

export function Orders() {
  const [loaded, setLoaded] = useState<Loaded>("loading"), [search, setSearch] = useState("");
  const asked = useRef({ q: "", page: 1 }), reads = useRef(0);
  const load = useCallback(async (next = asked.current) => {
    // Only the latest search or page is shown: a slower, older answer is dropped.
    asked.current = next; const read = ++reads.current;
    setLoaded("loading");
    const answer = await loadOrders(next.q, next.page);
    if (read === reads.current) setLoaded(answer);
  }, []);
  useEffect(() => { void load(); }, [load]);
  return <div className={styles.page}>
    <p className={styles.backRow}><Link className={styles.link} href="/office/setup" prefetch={false}>‹ Setup</Link></p>
    <h1 className={frame.heading}>Work orders</h1>
    <form role="search" className={styles.search} onSubmit={event => { event.preventDefault(); void load({ q: search.trim(), page: 1 }); }}>
      <label htmlFor="order-search">Find an order by reference or client</label>
      <div><input id="order-search" type="search" maxLength={100} value={search} onChange={event => setSearch(event.target.value)}/>
        <button type="submit" className={`${frame.button} ${styles.button}`}>Search</button></div>
    </form>
    <OrdersView loaded={loaded} onPage={page => void load({ ...asked.current, page })} onRetry={() => void load()} onClear={() => { setSearch(""); void load({ q: "", page: 1 }); }}/>
  </div>;
}
