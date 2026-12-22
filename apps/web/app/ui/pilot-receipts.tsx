"use client";
import * as React from "react";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { isReceiptDate, parseReceiptPounds, pilotStageReceiptsViewV1 } from "@jobguard/api/customer-invoice-contracts";
import { notifyInvoiceChanged } from "./customer-payment-status";

// PILOT-RECEIPTS (pilot only). A builder records money the customer has already paid them outside Complete Works (a bank
// transfer, cash, a cheque), or puts right one recorded by mistake. Nothing here takes a payment or sends anything.
export type PilotReceipt = { id: string; paidOn: string; amountPence: number; method: string; reference: string; reversed: boolean; reversalReason?: string | undefined };
export type PilotReceiptEntry = { paidOn: string; amountPence: number; method: string; reference: string };

const METHODS: Record<string, string> = { bank_transfer: "Bank transfer", cash: "Cash", card_elsewhere: "Card (taken outside Complete Works)", cheque: "Cheque", other: "Other" };
const pounds = (p: number) => `£${(p / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ukDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const amountText = (p: number) => p > 0 ? `${Math.trunc(p / 100)}.${String(p % 100).padStart(2, "0")}` : "";
const today = () => new Date().toISOString().slice(0, 10);

export const PILOT_RECEIPT_WORDS = {
  heading: "Record a payment you've received",
  explain: "Use this once your customer's money is in your bank or in your hand. Complete Works takes no payment and sends nothing to your customer.",
  invalid: "Enter the amount in pounds, the date the money arrived and a reference of up to 120 characters.",
  reasonInvalid: "Say in 3 to 240 characters why you're undoing this payment.",
  unknown: "We couldn't confirm whether that was saved. Check the payments below before you record it again.",
  conflict: "This payment changed since you opened it. Check the payments below.",
  refused: "That wasn't saved. Check the amount, date and reference.",
  loadFailed: "Payments could not load. Nothing has been changed.",
} as const;

export function PilotReceiptPanel({ balancePence, receipts, busy, paused, error, designed, onRecord, onUndo, onCheckAgain, testId, refreshing = false }: {
  balancePence: number; receipts: PilotReceipt[]; busy: boolean; paused: boolean; error: string; designed?: boolean | undefined; refreshing?: boolean | undefined;
  onRecord: (entry: PilotReceiptEntry) => void; onUndo: (paymentId: string, reason: string) => void; onCheckAgain: () => void; testId?: string | undefined;
}) {
  const [amount, setAmount] = React.useState(() => amountText(balancePence));
  const [paidOn, setPaidOn] = React.useState(today);
  const [method, setMethod] = React.useState("bank_transfer");
  const [reference, setReference] = React.useState("");
  const [reason, setReason] = React.useState("Recorded by mistake");
  const [problem, setProblem] = React.useState("");
  // The reason box shows only for the payment being undone, after its Undo is pressed.
  const [undoing, setUndoing] = React.useState<string | null>(null);
  // After a payment is saved or undone, the amount box offers what is still owed.
  const settled = `${receipts.length}:${receipts.filter(r => r.reversed).length}`;
  const recorded = React.useRef(settled);
  React.useEffect(() => { if (settled !== recorded.current) { recorded.current = settled; setAmount(amountText(balancePence)); } }, [settled, balancePence]);
  const disabled = busy || paused;
  function record() {
    const amountPence = parseReceiptPounds(amount);
    if (amountPence === null || !isReceiptDate(paidOn) || reference.trim().length < 1 || reference.trim().length > 120) { setProblem(PILOT_RECEIPT_WORDS.invalid); return; }
    setProblem(""); onRecord({ paidOn, amountPence, method, reference: reference.trim() });
  }
  function undo(id: string) {
    if (reason.trim().length < 3 || reason.trim().length > 240) { setProblem(PILOT_RECEIPT_WORDS.reasonInvalid); return; }
    setProblem(""); setUndoing(null); onUndo(id, reason.trim());
  }
  return <section className="customer-receipts" data-testid={testId ?? "pilot-receipts"} aria-busy={busy}>
    <h4>{PILOT_RECEIPT_WORDS.heading}</h4>
    <p>{PILOT_RECEIPT_WORDS.explain}</p>
    <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <legend>Payment received</legend>
      <label>Amount (£)<input data-testid="pilot-receipt-amount" inputMode="decimal" maxLength={14} value={amount} onChange={e => setAmount(e.target.value)} /></label>
      <label>Date the money arrived<input data-testid="pilot-receipt-date" type="date" min="0001-01-01" max="9999-12-31" value={paidOn} onChange={e => setPaidOn(e.target.value)} /></label>
      <label>How they paid<select data-testid="pilot-receipt-method" value={method} onChange={e => setMethod(e.target.value)}>
        {Object.entries(METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Reference (for example the bank reference)<input data-testid="pilot-receipt-reference" value={reference} maxLength={120} onChange={e => setReference(e.target.value)} /></label>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={record}>Record payment</button>
    </fieldset>
    <h5>Payments recorded</h5>
    {receipts.length === 0 && <p>No payments recorded yet.</p>}
    {receipts.map(r => <article key={r.id} data-testid="pilot-receipt-row">
      <p>{ukDate(r.paidOn)} · {pounds(r.amountPence)} · {METHODS[r.method] ?? "Other"} · {r.reference}</p>
      {r.reversed ? <p>Undone: {r.reversalReason ?? ""}. This payment no longer counts.</p>
        : undoing === r.id ? <>
          <label>Why you're undoing it<input data-testid="pilot-receipt-undo-reason" maxLength={240} disabled={disabled} value={reason} onChange={e => setReason(e.target.value)} /></label>
          <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={() => undo(r.id)}>Confirm undo</button>
          <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={() => setUndoing(null)}>Keep it</button></>
        : <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={() => setUndoing(r.id)}>Undo this payment</button>}
    </article>)}
    {(busy || refreshing) && !paused && <p aria-live="polite" data-testid="pilot-receipt-wait">{busy ? "Saving…" : "Updating the payments list…"}</p>}
    {paused && <button className={designed ? "btn" : undefined} type="button" disabled={busy} onClick={onCheckAgain}>Check the payments again</button>}
    {(problem || error) && <p role="alert">{problem || error}</p>}
  </section>;
}

/** A pilot deposit or stage invoice's payments, read from and written to the job's stage-invoice route. */
export function PilotStageReceipts({ jobId, stageInvoiceId, designed, onChanged }: { jobId: string; stageInvoiceId: string; designed?: boolean | undefined; onChanged: () => void }) {
  const [stage, setStage] = React.useState<{ balancePence: number; receipts: PilotReceipt[] } | null>(null);
  const [busy, setBusy] = React.useState(false), [paused, setPaused] = React.useState(false), [error, setError] = React.useState(""), [failed, setFailed] = React.useState(false);
  const writing = React.useRef(false), sequence = React.useRef(0), active = React.useRef(true);
  const base = `/api/jobs/${jobId}/stage-invoices`;
  const take = React.useCallback((raw: unknown) => {
    const found = pilotStageReceiptsViewV1.parse(raw).stageInvoices.find(s => s.id === stageInvoiceId);
    if (!found) throw new Error("STAGE_INVOICE_MISSING");
    return { balancePence: Number(found.balancePence), receipts: found.receipts.map(r => ({ ...r, amountPence: Number(r.amountPence) })) };
  }, [stageInvoiceId]);
  const load = React.useCallback(async () => {
    if (writing.current) return;
    const current = ++sequence.current;
    try {
      const response = await fetch(base, { cache: "no-store" });
      if (!response.ok) throw new Error("UNAVAILABLE");
      const next = take(await response.json());
      if (!active.current || current !== sequence.current) return;
      setStage(next); setFailed(false); setPaused(false); setError("");
    } catch { if (active.current && current === sequence.current) { setFailed(true); setError(PILOT_RECEIPT_WORDS.loadFailed); } }
  }, [base, take]);
  React.useEffect(() => { active.current = true; void load(); return () => { active.current = false; sequence.current++; }; }, [load]);
  async function send(body: Record<string, unknown>) {
    // One press at a time: a second tap while the first is on its way does nothing.
    if (writing.current || paused) return;
    writing.current = true; setBusy(true); setError("");
    const current = ++sequence.current;
    try {
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, commandId: crypto.randomUUID() }) });
      if (!active.current || current !== sequence.current) return;
      if (!response.ok) {
        if (response.status >= 500) { setPaused(true); setError(PILOT_RECEIPT_WORDS.unknown); }
        else setError(response.status === 409 ? PILOT_RECEIPT_WORDS.conflict : PILOT_RECEIPT_WORDS.refused);
        return;
      }
      setStage(take(await response.json()));
      notifyInvoiceChanged(jobId); onChanged();
    } catch { if (active.current && current === sequence.current) { setPaused(true); setError(PILOT_RECEIPT_WORDS.unknown); } }
    finally { writing.current = false; if (active.current) setBusy(false); }
  }
  if (!stage) return failed ? <section role="alert"><h4>{PILOT_RECEIPT_WORDS.heading}</h4><p>{error}</p>
    <button className={designed ? "btn" : undefined} type="button" onClick={() => void load()}>Try again</button></section>
    : <section aria-live="polite"><h4>{PILOT_RECEIPT_WORDS.heading}</h4><p>Loading payments…</p></section>;
  return <PilotReceiptPanel testId="pilot-stage-receipts" balancePence={stage.balancePence} receipts={stage.receipts} busy={busy} paused={paused} error={error} designed={designed}
    onRecord={entry => void send({ version: "v2-stage-receipt.record.v1", stageInvoiceId, ...entry })}
    onUndo={(paymentId, reason) => void send({ version: "v2-stage-receipt.reverse.v1", paymentId, reason })}
    onCheckAgain={() => void load()} />;
}
