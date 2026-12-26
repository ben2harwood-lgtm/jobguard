"use client";
import * as React from "react";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { isReceiptDate, parseReceiptPounds, pilotStageReceiptsViewV1 } from "@jobguard/api/customer-invoice-contracts";
import { notifyInvoiceChanged } from "./customer-payment-status";

// PILOT-RECEIPTS (pilot only). A builder records money the customer has already paid them outside Complete Works (a bank
// transfer, cash, a cheque), or puts right one recorded by mistake. Nothing here takes a payment or sends anything.
export type PilotReceipt = { id: string; paidOn: string; amountPence: number; method: string; reference: string; reversed: boolean; reversalReason?: string | undefined };
/** commandId: one per attempt. A retry of the same payment re-sends it, so the server replays rather than records twice. */
export type PilotReceiptEntry = { commandId: string; paidOn: string; amountPence: number; method: string; reference: string };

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
  loadFailed: "Payments could not load. Nothing has been changed. Reload the page to try again.",
  another: "Record another payment",
} as const;
/** Demo walk 23 Dec: more than is owed is confirmed, never refused; the rest is kept as the customer's credit. */
export const overpaymentWords = (amountPence: number, balancePence: number) => balancePence > 0
  ? `${pounds(amountPence)} is more than the ${pounds(balancePence)} still owed on this invoice. If you record it, ${pounds(amountPence - balancePence)} is kept as credit for your customer.`
  : `Nothing is owed on this invoice. If you record ${pounds(amountPence)}, it is all kept as credit for your customer.`;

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
  // Demo walk 23 Dec: after a payment is saved the form closes and says so; only "Record another payment" opens a new one,
  // so a second tap can never record the rest as another payment.
  const [done, setDone] = React.useState<number | null>(null);
  const [over, setOver] = React.useState<PilotReceiptEntry | null>(null);
  const closed = React.useRef(false), attempt = React.useRef<string | null>(null);
  // The payment this attempt sent, and the receipts already saved when it was sent. Only a NEW receipt that matches it
  // (amount, date, method, reference) counts as this attempt saved: another sign-in's payment never does.
  const sent = React.useRef<{ entry: PilotReceiptEntry; known: Set<string> } | null>(null);
  // Any edit makes it a new payment with a new command id.
  const edit = (set: (value: string) => void) => (event: { target: { value: string } }) => { attempt.current = null; setOver(null); set(event.target.value); };
  // After a payment is saved or undone, the amount box offers what is still owed.
  const settled = `${receipts.length}:${receipts.filter(r => r.reversed).length}`;
  const recorded = React.useRef(settled);
  React.useEffect(() => {
    if (settled === recorded.current) return;
    recorded.current = settled; setAmount(amountText(balancePence));
    // The amount box now holds a different payment, so a press after this is a new attempt.
    if (!sent.current) attempt.current = null;
    // The saved payments now hold the one just sent (its reply, or a re-read after an unconfirmed save).
    const mine = sent.current;
    if (mine && receipts.some(r => !mine.known.has(r.id) && !r.reversed && r.amountPence === mine.entry.amountPence
      && r.paidOn === mine.entry.paidOn && r.method === mine.entry.method && r.reference === mine.entry.reference)) {
      closed.current = true; setDone(mine.entry.amountPence); sent.current = null; attempt.current = null;
    }
  }, [settled, balancePence, receipts]);
  // A refusal is an answer: that press wasn't saved, so a later re-read can't turn it into "Recorded".
  React.useEffect(() => { if (error && !paused) sent.current = null; }, [error, paused]);
  const disabled = busy || paused;
  function send(entry: PilotReceiptEntry) {
    if (closed.current) return;
    setOver(null); setProblem("");
    sent.current = { entry, known: new Set(receipts.map(r => r.id)) };
    onRecord(entry);
  }
  function record() {
    if (closed.current || disabled) return;
    const amountPence = parseReceiptPounds(amount);
    if (amountPence === null || !isReceiptDate(paidOn) || reference.trim().length < 1 || reference.trim().length > 120) { setProblem(PILOT_RECEIPT_WORDS.invalid); return; }
    attempt.current ??= crypto.randomUUID();
    const entry = { commandId: attempt.current, paidOn, amountPence, method, reference: reference.trim() };
    if (amountPence > balancePence) { setProblem(""); setOver(entry); return; }
    send(entry);
  }
  function another() { closed.current = false; attempt.current = null; setDone(null); setProblem(""); }
  function undo(id: string) {
    if (reason.trim().length < 3 || reason.trim().length > 240) { setProblem(PILOT_RECEIPT_WORDS.reasonInvalid); return; }
    setProblem(""); setUndoing(null); onUndo(id, reason.trim());
  }
  return <section className="customer-receipts" data-testid={testId ?? "pilot-receipts"} aria-busy={busy}>
    <h4>{PILOT_RECEIPT_WORDS.heading}</h4>
    <p>{PILOT_RECEIPT_WORDS.explain}</p>
    {done !== null ? <div data-testid="pilot-receipt-recorded">
      <p role="status"><strong>{`Recorded ${pounds(done)}.`}</strong> {balancePence > 0 ? `${pounds(balancePence)} is still owed on this invoice.` : "Nothing more is owed on this invoice."}</p>
      <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={another}>{PILOT_RECEIPT_WORDS.another}</button>
    </div> : <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <legend>Payment received</legend>
      <label>Amount (£)<input data-testid="pilot-receipt-amount" inputMode="decimal" maxLength={14} value={amount} onChange={edit(setAmount)} /></label>
      <label>Date the money arrived<input data-testid="pilot-receipt-date" type="date" min="0001-01-01" max="9999-12-31" value={paidOn} onChange={edit(setPaidOn)} /></label>
      <label>How they paid<select data-testid="pilot-receipt-method" value={method} onChange={edit(setMethod)}>
        {Object.entries(METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Reference (for example the bank reference)<input data-testid="pilot-receipt-reference" value={reference} maxLength={120} onChange={edit(setReference)} /></label>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={record}>Record payment</button>
      {over && <div role="group" aria-label="More than is owed" data-testid="pilot-receipt-overpayment">
        <p>{overpaymentWords(over.amountPence, balancePence)}</p>
        <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => send(over)}>{`Yes, record ${pounds(over.amountPence)}`}</button>
        <button className={designed ? "btn" : undefined} type="button" onClick={() => setOver(null)}>Change the amount</button>
      </div>}
    </fieldset>}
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
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: crypto.randomUUID(), ...body }) });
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
