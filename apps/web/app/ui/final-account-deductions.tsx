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
type Stage = { id: string; number: string; netPence: string; taxPence: string; totalPence: string; issuedOn?: string };
type Final = { number: string; less: { stageInvoiceId: string; number: string; netPence: string; taxPence: string }[] } | null;
export type StageRead = { stageInvoices: Stage[]; finalInvoice?: Final };
export type Deduction = { number: string; netPence: number; taxPence: number };
export type DeductionSummary = { less: Deduction[]; leftNetPence: number; leftTaxPence: number; leftTotalPence: number; finalNumber: string | null };

/** The account's totals less the invoices already issued against it, exactly as the final invoice takes them off. */
export function deductionSummary(totals: { netPence: number; taxPence: number }, read: StageRead): DeductionSummary | null {
  const final = read.finalInvoice ?? null;
  const less: Deduction[] = final
    ? final.less.map(row => ({ number: row.number, netPence: Number(row.netPence), taxPence: Number(row.taxPence) }))
    : read.stageInvoices.map(row => ({ number: row.number, netPence: Number(row.netPence), taxPence: Number(row.taxPence) }));
  if (!less.length) return null;
  const leftNetPence = totals.netPence - less.reduce((sum, row) => sum + row.netPence, 0);
  const leftTaxPence = totals.taxPence - less.reduce((sum, row) => sum + row.taxPence, 0);
  return { less, leftNetPence, leftTaxPence, leftTotalPence: leftNetPence + leftTaxPence, finalNumber: final?.number ?? null };
}

const pounds = (pence: number) => `${pence < 0 ? "−" : ""}£${(Math.abs(pence) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function FinalAccountDeductions({ jobId, netPence, taxPence }: { jobId: string; netPence: number; taxPence: number }) {
  const [read, setRead] = useState<StageRead | null>(null);
  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const response = await jobPageFetch(`/api/jobs/${encodeURIComponent(jobId)}/stage-invoices`, { cache: "no-store" });
      if (mine !== reads.current) return;
      // Off V2 (404), or not the owner: nothing to take off, so nothing is shown.
      setRead(response.ok ? await response.json() as StageRead : null);
    } catch { if (mine === reads.current) setRead(null); }
  }, [jobId]);
  useEffect(() => {
    void load();
    const changed = (event: Event) => { if ((event as CustomEvent<{ jobId?: string }>).detail?.jobId === jobId) void load(); };
    window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    return () => window.removeEventListener(INVOICE_CHANGED_EVENT, changed);
  }, [load, jobId]);
  const summary = read ? deductionSummary({ netPence, taxPence }, read) : null;
  return summary ? <DeductionsView summary={summary} vat={taxPence !== 0 || summary.less.some(row => row.taxPence !== 0)}/> : null;
}

/** The card itself: each invoice taken off, and what is left (or due on the final invoice once it is issued). */
export function DeductionsView({ summary, vat }: { summary: DeductionSummary; vat: boolean }) {
  return <section aria-label="Already invoiced" data-testid="final-account-deductions">
    <h3>{summary.finalNumber ? `Taken off final invoice ${summary.finalNumber}` : "Already invoiced, taken off the final invoice"}</h3>
    <ul>{summary.less.map(row => <li key={row.number} data-testid="final-account-less">
      Less invoice {row.number}: <strong>{pounds(-(row.netPence + row.taxPence))}</strong>{vat ? ` (${pounds(row.netPence)} + VAT ${pounds(row.taxPence)})` : ""}
    </li>)}</ul>
    <p>{summary.finalNumber ? "Due on the final invoice" : "Left to invoice"}: <strong data-testid="final-account-left">{pounds(summary.leftTotalPence)}</strong>
      {vat ? ` (${pounds(summary.leftNetPence)} + VAT ${pounds(summary.leftTaxPence)})` : ""}</p>
  </section>;
}
