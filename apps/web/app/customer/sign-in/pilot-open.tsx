"use client";
// CW-47 / CW-31: a pilot customer arrives here from the link in their builder's email. One tap opens the quote, or
// the one extra when the link ends in "/extra" (CW-47 extras send).
// The link's secret is taken out of the address bar before anything else happens. No sign-in wording.
import { useEffect, useState } from "react";
import styles from "../quote/pilot-quote.module.css";
import { EXPIRED } from "../quote/pilot-quote";

export default function PilotOpenQuote() {
  const [link, setLink] = useState<string[]>(), [extra, setExtra] = useState(false), [message, setMessage] = useState<string>(), [busy, setBusy] = useState(false), [ready, setReady] = useState(false);
  useEffect(() => {
    const parts = window.location.hash.slice(1).split("/");
    window.history.replaceState(null, "", "/customer/sign-in");
    // React may run this twice in development; the second run finds the address already cleaned, so it only adds a link.
    if (parts.length === 4) setLink(parts);
    if (parts.length === 5 && parts[4] === "extra") { setLink(parts.slice(0, 4)); setExtra(true); }
    setReady(true);
  }, []);
  async function open() {
    if (!link || busy) return;
    setBusy(true);
    const [tenantId, jobId, customerId, token] = link;
    try {
      const response = await fetch("/api/customer-portal/signin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "customer-signin.v1", tenantId, jobId, customerId, token }), cache: "no-store" });
      if (response.ok) { window.location.replace(`/customer/${extra ? "extras" : "quote"}?job=${encodeURIComponent(jobId!)}`); return; }
      // Outside review P2: only a refusal ends the link here; a server failure keeps it so the customer can try again.
      if (response.status >= 400 && response.status < 500) { setLink(undefined); setMessage(EXPIRED); }
      else setMessage("We couldn't open this just now. Try again in a moment.");
    } catch { setMessage(`We couldn't open your ${extra ? "extra" : "quote"}. Check your connection and try again.`); }
    setBusy(false);
  }
  return <main className={styles.page}><article className={`${styles.card} ${styles.signin}`}>
    <h1 className={styles.title}>{extra ? "An extra for your job" : "Your quote"}</h1>
    {message && <p className={styles.muted} role="status">{message}</p>}
    {ready && !link && !message && <p className={styles.muted} role="status">Open the link in your builder’s email to see it.</p>}
    {link && <><p className={styles.muted}>{extra ? "Your builder has sent you an extra to look at." : "Your builder has sent you a quote to look at."}</p>
      <button type="button" className={styles.accept} disabled={busy} onClick={() => void open()}>{busy ? "Opening…" : extra ? "Open the extra" : "Open your quote"}</button></>}
  </article></main>;
}
