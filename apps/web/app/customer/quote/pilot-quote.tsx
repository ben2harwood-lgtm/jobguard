"use client";
// CW-47 / CW-31: the page a real pilot customer sees when they open the link in their builder's email.
// Firm first, then the job, each line with its price, one total, the legal cancellation text word for word,
// and a final check before acceptance. No ids, practice or sign-in wording. Nothing here takes a payment.
import { useEffect, useRef, useState } from "react";
import { SPOKEN_NOTES_LINE, roomTotals, type CustomerQuoteDocument, type QuoteDocument } from "@jobguard/core";
import styles from "./pilot-quote.module.css";

type Quote = { id: string; revision: number; hash: string; document: CustomerQuoteDocument };
type View = { jobId: string; jobRevision: number; status: string; quote: Quote | null; pilot?: { jobTitle: string; acceptedAt: string | null } };
type Line = { key: string; description: string; amount: string; price?: string };

export const EXPIRED = "This link has expired. Ask your builder to send a new one.";
export const UNAVAILABLE = "We couldn’t load your quote just now. Check your connection and reload this page.";
const gbp = (pence: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(pence / 100);
const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(iso));

/** Each room with its lines. A room shown as one total gives its lines no price of their own (#1132). */
export function pilotQuoteRooms(d: CustomerQuoteDocument): { name: string | null; lines: Line[]; total?: string }[] {
  const amount = (line: { quantity: string; unit: string }) => `${line.quantity} ${line.unit}`;
  if (!d.sections) return [{ name: null, lines: d.lines.map(line => ({ key: line.scopeItemId, description: line.description, amount: amount(line), ...(line.netPence === undefined ? {} : { price: gbp(line.netPence) }) })) }];
  return roomTotals(d as unknown as QuoteDocument).map((room, index) => ({
    name: room.name,
    lines: room.lines.map(line => ({ key: line.scopeItemId, description: line.description, amount: amount(line), ...(room.mode === "itemised" ? { price: gbp(line.netPence) } : {}) })),
    ...(room.mode === "room_total" ? { total: gbp(d.sections?.[index]?.totalPence ?? room.totalPence) } : {}),
  }));
}

/** Show the stored net after any discount, just before VAT. */
export function pilotQuoteTotals(d: Pick<CustomerQuoteDocument, "subtotalPence" | "discountPence" | "netPence" | "taxPence" | "totalPence">): { label: string; value: string; total?: true }[] {
  return [
    ...(d.discountPence > 0 ? [{ label: "Subtotal", value: gbp(d.subtotalPence) }, { label: "Discount", value: `−${gbp(d.discountPence)}` }] : []),
    ...(d.taxPence > 0 ? [{ label: "Job subtotal before VAT", value: gbp(d.netPence) }, { label: "VAT", value: gbp(d.taxPence) }] : []),
    { label: d.taxPence > 0 ? "Total including VAT" : "Total (no VAT charged)", value: gbp(d.totalPence), total: true as const },
  ];
}

/** Outside review A9.5: a timeout (408) or "too many tries" (429) can be retried; only other refusals end the link. */
export function pilotLinkEnded(status: number): boolean { return status >= 400 && status < 500 && status !== 408 && status !== 429; }

export default function PilotCustomerQuote() {
  const [view, setView] = useState<View>(), [problem, setProblem] = useState<string>(), [busy, setBusy] = useState(false), [commandId, setCommandId] = useState<string>(), [justAccepted, setJustAccepted] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const submitting = useRef(false);
  /** Outside review P2: only a refusal means the link has ended; a server or connection failure can be retried. */
  async function read(): Promise<View | null> {
    const jobId = new URLSearchParams(window.location.search).get("job");
    const response = await fetch("/api/customer-portal/quote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "customer-quote-read.v1", jobId }), cache: "no-store" });
    if (response.ok) return await response.json() as View;
    if (pilotLinkEnded(response.status)) { setProblem(EXPIRED); return null; }
    throw new Error("unavailable");
  }
  useEffect(() => {
    void read().then(next => { if (next) setView(next); }).catch(() => setProblem(UNAVAILABLE));
  }, []);
  async function accept() {
    if (!confirming || !view?.quote || submitting.current) return;
    submitting.current = true;
    setBusy(true); setProblem(undefined);
    try {
      const id = commandId ?? crypto.randomUUID(); setCommandId(id);
      const response = await fetch("/api/customer-portal/quote-accept", { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", body: JSON.stringify({ version: "customer-quote-acceptance.v1", commandId: id, jobId: view.jobId, expectedJobRevision: view.jobRevision, target: { kind: "quote", id: view.quote.id, revision: view.quote.revision, hash: view.quote.hash } }) });
      // Outside review P2: show the acceptance the server stored (its time, not this phone's clock).
      if (response.ok) {
        setJustAccepted(true);
        const fresh = await read().catch(() => null);
        // Outside review A9.4: if the re-read fails or lags, say it's accepted but give no date until the stored one arrives.
        setView(fresh?.pilot?.acceptedAt && fresh.status !== "quoting" ? fresh
          : { ...view, status: "accepted", pilot: { jobTitle: view.pilot?.jobTitle ?? "", acceptedAt: null } });
      }
      else setProblem("We couldn't record your acceptance. Reload this page to see the latest quote, or ask your builder to send a new link.");
    } catch { setProblem("We couldn't confirm your acceptance. Check your connection and tap Confirm and accept again."); }
    finally { submitting.current = false; setBusy(false); }
  }
  const d = view?.quote?.document, firm = d?.issuer.name;
  const site = d?.jobParties ? [d.jobParties.site.unit, ...d.jobParties.site.addressLines, d.jobParties.site.town, d.jobParties.site.postcode].filter(Boolean).join(", ") : d?.customer.address.join(", ");
  const acceptedAt = view?.pilot?.acceptedAt;
  const accepted = view?.status !== "quoting" && (acceptedAt || justAccepted);
  return <main className={styles.page}>
    {!view && <p className={styles.notice} role="status">{problem ?? "Loading your quote…"}</p>}
    {view && !d && <p className={styles.notice} role="status">There is no quote to look at right now. Ask your builder to send a new link.</p>}
    {view && d && <article className={styles.card}>
      <header className={styles.head}>
        <p className={styles.firm}>{firm}</p>
        <h1 className={styles.title}>{view.pilot?.jobTitle || "Your quote"}</h1>
        {site && <p className={styles.muted}>{site}</p>}
        <p className={styles.muted}>Quote {d.reference} · for {d.customer.name}</p>
      </header>
      <section aria-labelledby="pq-work">
        <h2 id="pq-work" className={styles.h2}>The work</h2>
        {pilotQuoteRooms(d).map(room => <div key={room.name ?? "lines"} className={styles.room}>
          {room.name && <h3 className={styles.h3}>{room.name}</h3>}
          <ul className={styles.lines}>{room.lines.map(line => <li key={line.key} className={styles.line}><span><b>{line.description}</b><small>{line.amount}</small></span>{line.price && <span className={styles.price}>{line.price}</span>}</li>)}</ul>
          {room.total && <p className={styles.roomTotal}><span>{room.name} total</span><span>{room.total}</span></p>}
        </div>)}
        <dl className={styles.totals}>{pilotQuoteTotals(d).map(row => <div key={row.label} className={row.total ? styles.grand : styles.row}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
      </section>
      {(d.exclusions.length > 0 || d.qualifications.length > 0) && <section aria-labelledby="pq-includes">
        <h2 id="pq-includes" className={styles.h2}>What this price includes and doesn&apos;t</h2>
        {d.exclusions.length > 0 && <><h3 className={styles.h3}>Not included</h3><ul className={styles.list}>{d.exclusions.map((text, i) => <li key={i}>{text}</li>)}</ul></>}
        {d.qualifications.length > 0 && <><h3 className={styles.h3}>Good to know</h3><ul className={styles.list}>{d.qualifications.map((text, i) => <li key={i}>{text}</li>)}</ul></>}
      </section>}
      {d.spokenNotes && <p className={styles.muted}>{SPOKEN_NOTES_LINE}</p>}
      {d.cancellationKit && <section aria-labelledby="pq-cancel">
        <h2 id="pq-cancel" className={styles.h2}>Your right to cancel</h2>
        <div className={styles.legal}>{d.cancellationKit.text.split("\n").map((row, i) => <p key={i}>{row}</p>)}</div>
      </section>}
      <p className={styles.muted}>Questions about this quote? Contact {firm} at <a href={`mailto:${d.issuer.email}`}>{d.issuer.email}</a>.</p>
      {problem && <p className={styles.problem} role="alert">{problem}</p>}
      {accepted && <div className={styles.accepted} role="status"><strong>{acceptedAt ? `You accepted this quote on ${day(acceptedAt)}.` : "You accepted this quote."}</strong><p>{firm} will be in touch about a start date.</p></div>}
      {!accepted && view.status !== "quoting" && <p className={styles.notice} role="status">This quote can no longer be accepted online. Contact {firm} about it.</p>}
      {view.status === "quoting" && (confirming
        ? <section aria-labelledby="pq-check" className={styles.check}>
            <h2 id="pq-check" className={styles.h2}>Accept this quote from {firm} for {gbp(d.totalPence)}?</h2>
            <button type="button" autoFocus aria-describedby="pq-check" disabled={busy} onClick={() => setConfirming(false)}>Go back</button>
            <button type="button" className={styles.accept} disabled={busy} onClick={() => void accept()}>{busy ? "Accepting…" : "Confirm and accept"}</button>
          </section>
        : <button type="button" className={styles.accept} onClick={() => setConfirming(true)}>Accept this quote</button>)}
    </article>}
  </main>;
}
