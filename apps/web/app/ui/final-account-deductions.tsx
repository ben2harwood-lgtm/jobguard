"use client";
import * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { INVOICE_CHANGED_EVENT } from "./customer-payment-status";
import { jobPageFetch } from "./job-page-fetch";

/**
 * G1 walk fault 9 (28 Dec): the final account screen showed the job's whole total, while the final invoice took the
 * deposit off. This card shows the same deduction the invoice makes: each deposit or stage invoice already issued
 * (net and VAT, as the final invoice takes them off), and what is left to invoice. Once the final invoice is issued it
 * shows that invoice's own deductions. Outside V2, or with no deposit or stage invoice issued, it shows nothing.
 */
type Stage = { id: string; number: string; netPence: string; taxPence: string; totalPence: string; issuedOn?: string;
  creditedNetPence?: string; creditedTaxPence?: string;
  /** The VAT number the invoice was issued under (null: the builder wasn't VAT-registered), as recorded at issue. */
  vatNumber: string | null };
type Final = { number: string; less: { stageInvoiceId: string; number: string; netPence: string; taxPence: string }[];
  netDuePence?: string; taxDuePence?: string; totalDuePence?: string } | null;
export type StageRead = { stageInvoices: Stage[]; finalInvoice?: Final };
export type Deduction = { number: string; netPence: number; taxPence: number };
export type DeductionSummary = { less: Deduction[]; leftNetPence: number; leftTaxPence: number; leftTotalPence: number; finalNumber: string | null;
  /** The job is invoiced with VAT: decided from the VAT number its invoices were issued under, never from their rates. */
  vatRegistered: boolean };

/**
 * What the final invoice takes off and what it comes to.
 * - Once the final invoice is issued: that invoice's own figures, as the server returns them (review P1). A later
 *   account with extras added after it never changes them; those extras go on their own invoice.
 * - Before: the account's totals less each deposit and stage invoice. A job whose invoices carry no VAT (a builder who
 *   isn't VAT-registered, 2324's one mode per job) is invoiced net only, so nothing is added for VAT (review P2).
 *   Codex Z12 P1: whether the job is invoiced net only comes from the VAT registration its invoices were issued under
 *   (2324 keeps one mode per job), never from their VAT figures: a VAT-registered job's zero-rated deposit carries no
 *   VAT, but the rest of the job still does.
 * - CREDIT-NOTE B (2373): each deposit or stage invoice is taken off as it stands after its credit notes, as the final
 *   invoice takes it off; one credited in full is not taken off at all.
 */
export function deductionSummary(totals: { netPence: number; taxPence: number }, read: StageRead): DeductionSummary | null {
  const final = read.finalInvoice ?? null;
  const less: Deduction[] = final
    ? final.less.map(row => ({ number: row.number, netPence: Number(row.netPence), taxPence: Number(row.taxPence) }))
    : read.stageInvoices.map(row => ({ number: row.number, netPence: Number(row.netPence) - Number(row.creditedNetPence ?? "0"),
      taxPence: Number(row.taxPence) - Number(row.creditedTaxPence ?? "0") })).filter(row => row.netPence > 0);
  if (!less.length) return null;
  const vatRegistered = read.stageInvoices.some(row => row.vatNumber !== null);
  if (final && final.netDuePence !== undefined && final.taxDuePence !== undefined && final.totalDuePence !== undefined) {
    return { less, leftNetPence: Number(final.netDuePence), leftTaxPence: Number(final.taxDuePence), leftTotalPence: Number(final.totalDuePence),
      finalNumber: final.number, vatRegistered };
  }
  const leftNetPence = totals.netPence - less.reduce((sum, row) => sum + row.netPence, 0);
  const leftTaxPence = vatRegistered ? totals.taxPence - less.reduce((sum, row) => sum + row.taxPence, 0) : 0;
  return { less, leftNetPence, leftTaxPence, leftTotalPence: leftNetPence + leftTaxPence, finalNumber: final?.number ?? null, vatRegistered };
}

const pounds = (pence: number) => `${pence < 0 ? "−" : ""}£${(Math.abs(pence) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const digits = /^-?\d{1,15}$/u;
const pence = (value: unknown) => typeof value === "string" && digits.test(value);
const row = (value: unknown) => typeof value === "object" && value !== null && typeof (value as Deduction).number === "string"
  && pence((value as Stage).netPence) && pence((value as Stage).taxPence);
const optional = (value: unknown) => value === undefined || pence(value);
/**
 * A stage row: its credited figures, when given, are whole pence and never more than the invoice (CREDIT-NOTE B), and
 * it says which VAT registration it was issued under, a VAT number or null for none (Codex Z12 P1).
 */
const stageRow = (value: unknown) => row(value) && optional((value as Stage).creditedNetPence) && optional((value as Stage).creditedTaxPence)
  && Number((value as Stage).creditedNetPence ?? "0") >= 0 && Number((value as Stage).creditedTaxPence ?? "0") >= 0
  && Number((value as Stage).creditedNetPence ?? "0") <= Number((value as Stage).netPence)
  && Number((value as Stage).creditedTaxPence ?? "0") <= Number((value as Stage).taxPence)
  && (typeof (value as Stage).vatNumber === "string" || (value as Stage).vatNumber === null);

/**
 * Codex Z10 P2: the stage-invoices answer, checked before it is used. Anything unexpected is refused (null) rather than
 * rendered: a missing list or a money figure that isn't whole pence. A final invoice must carry its own due figures.
 */
export function parseStageRead(value: unknown): StageRead | null {
  if (typeof value !== "object" || value === null) return null;
  const { stageInvoices, finalInvoice } = value as { stageInvoices?: unknown; finalInvoice?: unknown };
  if (!Array.isArray(stageInvoices) || !stageInvoices.every(stageRow)) return null;
  if (finalInvoice === undefined || finalInvoice === null) return { stageInvoices: stageInvoices as Stage[], finalInvoice: null };
  const final = finalInvoice as NonNullable<Final>;
  if (typeof final !== "object" || typeof final.number !== "string" || !Array.isArray(final.less) || !final.less.every(row)
    || !pence(final.netDuePence) || !pence(final.taxDuePence) || !pence(final.totalDuePence)) return null;
  return { stageInvoices: stageInvoices as Stage[], finalInvoice: final };
}

type Loaded = { kind: "read"; read: StageRead } | { kind: "none" } | { kind: "failed" };

export function FinalAccountDeductions({ jobId, netPence, taxPence }: { jobId: string; netPence: number; taxPence: number }) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "none" });
  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++reads.current, latest = () => mine === reads.current;
    try {
      const response = await jobPageFetch(`/api/jobs/${encodeURIComponent(jobId)}/stage-invoices`, { cache: "no-store" });
      if (!latest()) return;
      // Off V2 (404), or not the owner (401/403): nothing to take off, so nothing is shown. Any other failure says so
      // (Codex Z10 P2), so the account's whole total is never left looking like what is due.
      if (response.status === 404 || response.status === 401 || response.status === 403) { setLoaded({ kind: "none" }); return; }
      const read = response.ok ? parseStageRead(await response.json().catch(() => null)) : null;
      // Codex Z10 P2: checked again after the body is read, so an older answer never replaces a newer one.
      if (!latest()) return;
      setLoaded(read ? { kind: "read", read } : { kind: "failed" });
    } catch { if (latest()) setLoaded({ kind: "failed" }); }
  }, [jobId]);
  useEffect(() => {
    void load();
    const changed = (event: Event) => { if ((event as CustomEvent<{ jobId?: string }>).detail?.jobId === jobId) void load(); };
    window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(INVOICE_CHANGED_EVENT, changed);
  }, [load, jobId]);
  if (loaded.kind === "failed") return <div role="alert" data-testid="final-account-deductions-failed">
    <p>What&apos;s already been invoiced on this job couldn&apos;t load, so this total doesn&apos;t take off any deposit or stage invoice yet.</p>
    <button className="btn" style={{ minHeight: 44, minWidth: 44 }} type="button" onClick={() => void load()}>Try again</button></div>;
  const summary = loaded.kind === "read" ? deductionSummary({ netPence, taxPence }, loaded.read) : null;
  // VAT words for a job invoiced with VAT (review P2; Codex Z12 P1: by its recorded registration, not its rates).
  return summary ? <DeductionsView summary={summary} vat={summary.vatRegistered}/> : null;
}

/** The card itself: each invoice taken off, and what is left (or due on the final invoice once it is issued). */
export function DeductionsView({ summary, vat }: { summary: DeductionSummary; vat: boolean }) {
  return <section aria-label="Already invoiced" data-testid="final-account-deductions">
    <h3>{summary.finalNumber ? `Taken off final invoice ${summary.finalNumber}` : "Already invoiced, taken off the final invoice"}</h3>
    <ul>{summary.less.map(row => <li key={row.number} data-testid="final-account-less">
      Less invoice {row.number}: <strong>{pounds(-(row.netPence + row.taxPence))}</strong>{vat ? ` (${pounds(row.netPence)} + VAT ${pounds(row.taxPence)})` : ""}
    </li>)}</ul>
    {/* Review P2: the invoice's total after deductions, not what is still owed (payments and credit notes are in Money). */}
    <p>{summary.finalNumber ? `Final invoice ${summary.finalNumber} total, after these` : "Left to invoice"}: <strong data-testid="final-account-left">{pounds(summary.leftTotalPence)}</strong>
      {vat ? ` (${pounds(summary.leftNetPence)} + VAT ${pounds(summary.leftTaxPence)})` : ""}</p>
    {/* Codex Z10 P1: the issued invoice's saved total, not a balance; say where payments and credit notes are. */}
    {summary.finalNumber && <p data-testid="final-account-paid-note">This is the invoice&apos;s total. Payments and credit notes on it aren&apos;t taken off here.</p>}
  </section>;
}
