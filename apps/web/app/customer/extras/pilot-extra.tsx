"use client";
// CW-47 extras send / CW-31: the page a real pilot customer sees when they open the extra link in their builder's
// email. Firm first, then the job, the one extra with its price (VAT exactly as the accepted quote charged it) and one
// large button. No ids, revisions, practice or sign-in wording. Nothing here takes a payment.
import { useEffect, useState } from "react";
import styles from "../quote/pilot-quote.module.css";
import { EXPIRED } from "../quote/pilot-quote";

export type PilotExtraView = { version: "customer-variations.v1"; jobId: string; jobRevision: number;
  pilot: null | { jobRevision: number; jobTitle: string; firmName: string | null; reference: string | null; vatCharged: boolean;
    extra: { id: string; revision: number; hash: string; description: string; amount: { pence: number; currency: "GBP" };
      /** Outside review P1: VAT and total stored when the builder sent the link; what the customer agrees to. */
      vatPence: number; totalPence: number };
    current: boolean; agreedAt: string | null;
    /** Outside review BA12-1: an agreement the builder recorded (not the customer's own tap through this link). */
    recordedAt?: string | null } };

/** Outside review BA12 P2: only a refusal means the link has ended; anything else is a passing fault worth a retry. */
export const READ_FAILED = "We couldn't load this extra just now. Check your connection, then reload this page.";
export function pilotExtraReadProblem(status: number | null): string {
  return status !== null && [401, 403, 404, 409].includes(status) ? EXPIRED : READ_FAILED;
}
/** What the page says about an answer already on the job: the customer's own words only for their own tap. */
export function pilotExtraAnswered(p: { agreedAt: string | null; recordedAt?: string | null }, when: (iso: string) => string): string | null {
  if (p.agreedAt) return `You agreed to this extra on ${when(p.agreedAt)}.`;
  if (p.recordedAt) return `Your builder recorded this extra as agreed on ${when(p.recordedAt)}.`;
  return null;
}

const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(iso));
const gbp = (pence: number) => `${pence < 0 ? "−" : ""}${new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(Math.abs(pence) / 100)}`;

/** The money rows from the figures stored at send: the extra's own price, VAT only when charged, then one total. */
export function pilotExtraRows(stored: { netPence: number; vatPence: number; totalPence: number }, vatCharged: boolean): { label: string; value: string; total?: true }[] {
  return vatCharged
    ? [{ label: "Price", value: gbp(stored.netPence) }, { label: "VAT", value: gbp(stored.vatPence) }, { label: "Total including VAT", value: gbp(stored.totalPence), total: true as const }]
    : [{ label: "Total (no VAT charged)", value: gbp(stored.totalPence), total: true as const }];
}

export default function PilotCustomerExtra() {
  const [view, setView] = useState<PilotExtraView>(), [problem, setProblem] = useState<string>(), [busy, setBusy] = useState(false), [commandId, setCommandId] = useState<string>();
  async function load() {
    const jobId = new URLSearchParams(window.location.search).get("job");
    const response = await fetch("/api/customer-portal/variations/read", { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ version: "customer-variations-read.v1", jobId }) });
    if (!response.ok) throw Object.assign(new Error(), { status: response.status });
    setView(await response.json() as PilotExtraView);
  }
  useEffect(() => { void load().catch((error: { status?: number }) => setProblem(pilotExtraReadProblem(error?.status ?? null))); }, []);
  async function agree() {
    const p = view?.pilot;
    if (!view || !p || busy) return;
    setBusy(true); setProblem(undefined);
    const id = commandId ?? crypto.randomUUID(); setCommandId(id);
    try {
      const response = await fetch("/api/customer-portal/variation-approvals", { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
        body: JSON.stringify({ version: "customer-portal-approval.v1", commandId: id, jobId: view.jobId, expectedJobRevision: p.jobRevision,
          target: { kind: "variation", id: p.extra.id, revision: p.extra.revision, hash: p.extra.hash, amount: p.extra.amount } }) });
      if (response.ok) setView({ ...view, pilot: { ...p, agreedAt: new Date().toISOString() } });
      else {
        const body = await response.json().catch(() => null) as { message?: unknown } | null;
        setProblem(response.status === 409 && typeof body?.message === "string" ? body.message
          : "We couldn't record your answer. Reload this page, or ask your builder to send a new link.");
      }
    } catch { setProblem("We couldn't confirm your answer. Check your connection and tap the button again."); }
    finally { setBusy(false); }
  }
  const p = view?.pilot;
  const answered = p ? pilotExtraAnswered(p, day) : null;
  return <main className={styles.page}>
    {!view && <p className={styles.notice} role="status">{problem ?? "Loading…"}</p>}
    {view && !p && <p className={styles.notice} role="status">{EXPIRED}</p>}
    {p && <article className={styles.card}>
      <header className={styles.head}>
        {p.firmName && <p className={styles.firm}>{p.firmName}</p>}
        <h1 className={styles.title}>{p.jobTitle || "Your job"}</h1>
        <p className={styles.muted}>An extra for your job{p.reference ? ` (quote ${p.reference})` : ""}</p>
      </header>
      <section aria-labelledby="pe-extra">
        <h2 id="pe-extra" className={styles.h2}>The extra</h2>
        <p>{p.extra.description}</p>
        <dl className={styles.totals}>{pilotExtraRows({ netPence: p.extra.amount.pence, vatPence: p.extra.vatPence, totalPence: p.extra.totalPence }, p.vatCharged).map(row => <div key={row.label} className={row.total ? styles.grand : styles.row}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
      </section>
      {problem && <p className={styles.problem} role="alert">{problem}</p>}
      {answered && <div className={styles.accepted} role="status"><strong>{answered}</strong>{p.agreedAt && p.firmName && <p>{p.firmName} will see your answer on your job.</p>}</div>}
      {!answered && !p.current && <p className={styles.notice} role="status">{EXPIRED}</p>}
      {!answered && p.current && <button type="button" className={styles.accept} disabled={busy} onClick={() => void agree()}>{busy ? "Saving…" : "I agree to this extra"}</button>}
      {p.firmName && <p className={styles.muted}>Questions about this extra? Reply to the email from {p.firmName}.</p>}
    </article>}
  </main>;
}
