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
  sendAgain: "Send the same payment again",
  undoUnknown: "We couldn't confirm whether that undo was saved. Check the payments again before you record anything else.",
  balanceUpdating: "The amount still owed will show once the payments list has reloaded.",
  stayOnPage: "Stay on this page until this payment is confirmed.",
  notInList: "It isn't in the list: enter it again",
} as const;
/** Demo walk 23 Dec: more than is owed is confirmed, never refused; the rest is kept as the customer's credit. */
export const overpaymentWords = (amountPence: number, balancePence: number) => balancePence > 0
  ? `${pounds(amountPence)} is more than the ${pounds(balancePence)} still owed on this invoice. If you record it, ${pounds(amountPence - balancePence)} is kept as credit for your customer.`
  : `Nothing is owed on this invoice. If you record ${pounds(amountPence)}, it is all kept as credit for your customer.`;
/** The server's answer to one record command: saved (a reply to THIS command id, first time or replayed), refused (nothing was
 *  saved by it), or unknown (no answer, so it may or may not have been saved). */
export type PilotRecordOutcome = "saved" | "refused" | "unknown";
/** Words for a payment whose outcome is unknown. Only this exact payment, under the same command id, can be sent again. */
export const pendingWords = (entry: PilotReceiptEntry) =>
  `We couldn't confirm whether ${pounds(entry.amountPence)} (${METHODS[entry.method] ?? "Other"}, ${ukDate(entry.paidOn)}, reference ${entry.reference}) was saved. Send the same payment again to find out. If it was saved, it won't be recorded twice.`;

// Outside review A8.1/A8.3 (26 Dec): an unconfirmed payment is kept, with its command id and every detail, until the server
// answers that exact command. It survives a reload of the panel (session storage), and nothing else can be recorded meanwhile.
const pendingStore = (key: string | undefined) => {
  const store = typeof window === "undefined" || !key ? null : (() => { try { return window.sessionStorage; } catch { return null; } })();
  const name = `pilot-receipt-pending:${key ?? ""}`;
  return {
    read(): PilotReceiptEntry | null {
      try { const raw = store?.getItem(name); const value = raw ? JSON.parse(raw) as PilotReceiptEntry : null;
        return value && typeof value.commandId === "string" && typeof value.amountPence === "number" && typeof value.paidOn === "string"
          && typeof value.method === "string" && typeof value.reference === "string" ? value : null; } catch { return null; }
    },
    /** false when the browser can't keep it (private mode, storage full): the panel then asks the builder to stay on the page. */
    write(entry: PilotReceiptEntry | null): boolean {
      if (!store) return false;
      try { if (entry) store.setItem(name, JSON.stringify(entry)); else store.removeItem(name); return true; } catch { return false; }
    },
  };
};

/** listVersion: goes up each time the wrapper takes a fresh payments list from the server (a read or a readable reply), so the
 *  panel knows whether the balance on screen was read after a payment was saved. onCheckAgain resolves true when a re-read worked. */
export function PilotReceiptPanel({ balancePence, receipts, busy, error, designed, onRecord, onUndo, onCheckAgain, testId, pendingKey, refreshing = false, listVersion = 0 }: {
  balancePence: number; receipts: PilotReceipt[]; busy: boolean; error: string; designed?: boolean | undefined; refreshing?: boolean | undefined;
  onRecord: (entry: PilotReceiptEntry) => Promise<PilotRecordOutcome>; onUndo: (paymentId: string, reason: string) => Promise<PilotRecordOutcome>;
  onCheckAgain: () => Promise<boolean>; testId?: string | undefined; pendingKey?: string | undefined; listVersion?: number | undefined;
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
  const [done, setDone] = React.useState<{ amountPence: number; version: number } | null>(null);
  const [over, setOver] = React.useState<PilotReceiptEntry | null>(null);
  const store = pendingStore(pendingKey);
  const [pending, setPendingState] = React.useState<PilotReceiptEntry | null>(() => store.read());
  const [unkept, setUnkept] = React.useState(false);
  const setPending = (entry: PilotReceiptEntry | null) => { setUnkept(!store.write(entry) && entry !== null); setPendingState(entry); };
  // Round 2 (A8.1): after a re-read that worked, a pending payment that isn't in the list may be entered again.
  const [checked, setChecked] = React.useState(false);
  // Round 2 (A8.28): an undo whose answer was lost stops all recording until the payments have been read again.
  const [undoUnsure, setUndoUnsure] = React.useState(false);
  const closed = React.useRef(false), sending = React.useRef(false);
  const edit = (set: (value: string) => void) => (event: { target: { value: string } }) => { setOver(null); set(event.target.value); };
  // After a payment is saved or undone, the amount box offers what is still owed, and an open "more than is owed" question
  // is dropped (A8.4): it was asked against a balance that has changed.
  const settled = `${receipts.length}:${receipts.filter(r => r.reversed).length}`;
  const recorded = React.useRef(settled), reversals = React.useRef(receipts.filter(r => r.reversed).length);
  React.useEffect(() => {
    if (settled === recorded.current) return;
    recorded.current = settled; setAmount(amountText(balancePence)); setOver(null);
    // A8.19: an undo can take back the payment just confirmed, so "Recorded" goes and the form opens again.
    const undone = receipts.filter(r => r.reversed).length;
    if (undone > reversals.current) { closed.current = false; setDone(null); setUndoUnsure(false); }
    reversals.current = undone;
  }, [settled, balancePence, receipts]);
  const balance = React.useRef(balancePence);
  React.useEffect(() => { if (balance.current !== balancePence) { balance.current = balancePence; setOver(null); } }, [balancePence]);
  const disabled = busy;
  async function send(entry: PilotReceiptEntry) {
    if (closed.current || sending.current || undoUnsure) return;
    sending.current = true; setOver(null); setProblem("");
    // Round 2 (A8.1): the attempt is kept BEFORE it is sent, so a reload while it is on its way finds it and can only send
    // it again. A payment already unconfirmed stays kept until its own outcome is known: a refusal of the resend (a lapsed
    // sign-in, say) doesn't prove the first send saved nothing.
    const wasPending = pending?.commandId === entry.commandId;
    if (!wasPending) setUnkept(!store.write(entry));
    const version = listVersion;
    try {
      const outcome = await onRecord(entry);
      if (outcome === "saved") { setPending(null); closed.current = true; setDone({ amountPence: entry.amountPence, version }); }
      else if (outcome === "refused" && !wasPending) { store.write(null); setUnkept(false); }
      else setPending(entry);
      setChecked(false);
    } finally { sending.current = false; }
  }
  // Round 2 (A8.4): sending a kept payment again is checked against the balance now, the same as a new one.
  function sendAgain(entry: PilotReceiptEntry) {
    if (entry.amountPence > balancePence) { setProblem(""); setOver(entry); return; }
    void send(entry);
  }
  async function checkAgain() {
    const fresh = await onCheckAgain();
    if (fresh) { setChecked(true); setUndoUnsure(false); }
  }
  const inList = (entry: PilotReceiptEntry) => receipts.some(r => !r.reversed && r.amountPence === entry.amountPence && r.paidOn === entry.paidOn
    && r.method === entry.method && r.reference === entry.reference);
  function forget() { if (pending && checked && !inList(pending)) { setPending(null); setChecked(false); setAmount(amountText(balancePence)); } }
  function record() {
    if (closed.current || disabled || pending || undoUnsure) return;
    const amountPence = parseReceiptPounds(amount);
    if (amountPence === null || !isReceiptDate(paidOn) || reference.trim().length < 1 || reference.trim().length > 120) { setProblem(PILOT_RECEIPT_WORDS.invalid); return; }
    // One press, one new command: only an unconfirmed payment is ever sent again, and then exactly as it was.
    const entry = { commandId: crypto.randomUUID(), paidOn, amountPence, method, reference: reference.trim() };
    if (amountPence > balancePence) { setProblem(""); setOver(entry); return; }
    void send(entry);
  }
  function confirmOver(entry: PilotReceiptEntry) {
    // Asked against the balance on screen now; a changed balance has already dropped the question.
    if (entry.amountPence <= balancePence || over !== entry) { setOver(null); return; }
    void send(entry);
  }
  function another() { closed.current = false; setDone(null); setProblem(""); }
  async function undo(id: string) {
    if (reason.trim().length < 3 || reason.trim().length > 240) { setProblem(PILOT_RECEIPT_WORDS.reasonInvalid); return; }
    setProblem(""); setUndoing(null);
    if (await onUndo(id, reason.trim()) === "unknown") setUndoUnsure(true);
  }
  const overGroup = over && <div role="group" aria-label="More than is owed" data-testid="pilot-receipt-overpayment">
    <p>{overpaymentWords(over.amountPence, balancePence)}</p>
    <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => confirmOver(over)}>{`Yes, record ${pounds(over.amountPence)}`}</button>
    <button className={designed ? "btn" : undefined} type="button" onClick={() => setOver(null)}>{pending ? "Not now" : "Change the amount"}</button>
  </div>;
  return <section className="customer-receipts" data-testid={testId ?? "pilot-receipts"} aria-busy={busy}>
    <h4>{PILOT_RECEIPT_WORDS.heading}</h4>
    <p>{PILOT_RECEIPT_WORDS.explain}</p>
    {/* Round 2 (A8.2): the amount still owed shows only once the list has been read after this payment was saved. */}
    {done !== null ? <div data-testid="pilot-receipt-recorded">
      <p role="status"><strong>{`Recorded ${pounds(done.amountPence)}.`}</strong> {listVersion <= done.version ? PILOT_RECEIPT_WORDS.balanceUpdating
        : balancePence > 0 ? `${pounds(balancePence)} is still owed on this invoice.` : "Nothing more is owed on this invoice."}</p>
      <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={another}>{PILOT_RECEIPT_WORDS.another}</button>
    </div> : undoUnsure ? <div role="group" aria-label="Undo not confirmed" data-testid="pilot-receipt-undo-unsure">
      <p role="alert">{PILOT_RECEIPT_WORDS.undoUnknown}</p>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => void checkAgain()}>Check the payments again</button>
    </div> : pending ? <div role="group" aria-label="Payment not confirmed" data-testid="pilot-receipt-pending">
      <p role="alert">{pendingWords(pending)}</p>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => sendAgain(pending)}>{PILOT_RECEIPT_WORDS.sendAgain}</button>
      <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={() => void checkAgain()}>Check the payments again</button>
      {checked && !inList(pending) && <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={forget}>{PILOT_RECEIPT_WORDS.notInList}</button>}
      {overGroup}
    </div> : <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <legend>Payment received</legend>
      <label>Amount (£)<input data-testid="pilot-receipt-amount" inputMode="decimal" maxLength={14} value={amount} onChange={edit(setAmount)} /></label>
      <label>Date the money arrived<input data-testid="pilot-receipt-date" type="date" min="0001-01-01" max="9999-12-31" value={paidOn} onChange={edit(setPaidOn)} /></label>
      <label>How they paid<select data-testid="pilot-receipt-method" value={method} onChange={edit(setMethod)}>
        {Object.entries(METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Reference (for example the bank reference)<input data-testid="pilot-receipt-reference" value={reference} maxLength={120} onChange={edit(setReference)} /></label>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={record}>Record payment</button>
      {overGroup}
    </fieldset>}
    {unkept && <p role="note" data-testid="pilot-receipt-unkept">{PILOT_RECEIPT_WORDS.stayOnPage}</p>}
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
    {(busy || refreshing) && <p aria-live="polite" data-testid="pilot-receipt-wait">{busy ? "Saving…" : "Updating the payments list…"}</p>}
    {(problem || error) && <p role="alert">{problem || error}</p>}
  </section>;
}

/** A pilot deposit or stage invoice's payments, read from and written to the job's stage-invoice route. */
export function PilotStageReceipts({ jobId, stageInvoiceId, designed, onChanged }: { jobId: string; stageInvoiceId: string; designed?: boolean | undefined; onChanged: () => void }) {
  const [stage, setStage] = React.useState<{ balancePence: number; receipts: PilotReceipt[] } | null>(null);
  // Round 2 P2: a command's refusal and a read's failure are kept apart, so the re-read after a refusal doesn't wipe it.
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState(""), [readError, setReadError] = React.useState(""), [failed, setFailed] = React.useState(false), [refreshing, setRefreshing] = React.useState(false);
  const [listVersion, setListVersion] = React.useState(0);
  const writing = React.useRef(false), sequence = React.useRef(0), active = React.useRef(true);
  const base = `/api/jobs/${jobId}/stage-invoices`;
  const take = React.useCallback((raw: unknown) => {
    const found = pilotStageReceiptsViewV1.parse(raw).stageInvoices.find(s => s.id === stageInvoiceId);
    if (!found) throw new Error("STAGE_INVOICE_MISSING");
    return { balancePence: Number(found.balancePence), receipts: found.receipts.map(r => ({ ...r, amountPence: Number(r.amountPence) })) };
  }, [stageInvoiceId]);
  const load = React.useCallback(async (): Promise<boolean> => {
    if (writing.current) return false;
    const current = ++sequence.current;
    setRefreshing(true);
    try {
      const response = await fetch(base, { cache: "no-store" });
      if (!response.ok) throw new Error("UNAVAILABLE");
      const next = take(await response.json());
      if (!active.current || current !== sequence.current) return false;
      setStage(next); setListVersion(v => v + 1); setFailed(false); setReadError("");
      return true;
    } catch { if (active.current && current === sequence.current) { setFailed(true); setReadError(PILOT_RECEIPT_WORDS.loadFailed); } return false; }
    finally { if (active.current && current === sequence.current) setRefreshing(false); }
  }, [base, take]);
  React.useEffect(() => { active.current = true; void load(); return () => { active.current = false; sequence.current++; }; }, [load]);
  // The answer to this exact command: a 2xx reply (first time or the server's replay of the same command id) means it is saved;
  // a 4xx means it was not; anything else is unknown, and the panel keeps the payment to send again unchanged.
  async function send(body: Record<string, unknown>): Promise<PilotRecordOutcome> {
    // One press at a time: a second tap while the first is on its way does nothing.
    if (writing.current) return "refused";
    writing.current = true; setBusy(true); setError("");
    const current = ++sequence.current;
    // An undo whose answer is lost says so; undoing it again is safe (an undone payment can't be undone twice).
    const unknown = (): PilotRecordOutcome => { if (active.current && String(body.version).includes("reverse")) setError(PILOT_RECEIPT_WORDS.unknown); return "unknown"; };
    try {
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: crypto.randomUUID(), ...body }) });
      if (response.status >= 500) return unknown();
      if (!response.ok) { if (active.current) setError(response.status === 409 ? PILOT_RECEIPT_WORDS.conflict : PILOT_RECEIPT_WORDS.refused); return "refused"; }
      let next: { balancePence: number; receipts: PilotReceipt[] } | null = null;
      try { next = take(await response.json()); } catch { /* saved; the list is re-read below */ }
      if (active.current && current === sequence.current && next) { setStage(next); setListVersion(v => v + 1); }
      notifyInvoiceChanged(jobId); onChanged();
      return "saved";
    } catch { return unknown(); }
    finally { writing.current = false; if (active.current) { setBusy(false); if (current === sequence.current) void load(); } }
  }
  if (!stage) return failed ? <section role="alert"><h4>{PILOT_RECEIPT_WORDS.heading}</h4><p>{readError}</p>
    <button className={designed ? "btn" : undefined} type="button" onClick={() => void load()}>Try again</button></section>
    : <section aria-live="polite"><h4>{PILOT_RECEIPT_WORDS.heading}</h4><p>Loading payments…</p></section>;
  return <PilotReceiptPanel testId="pilot-stage-receipts" pendingKey={`${jobId}:${stageInvoiceId}`} balancePence={stage.balancePence} receipts={stage.receipts}
    busy={busy} refreshing={refreshing} error={error || readError} designed={designed} listVersion={listVersion}
    onRecord={entry => send({ version: "v2-stage-receipt.record.v1", stageInvoiceId, ...entry })}
    onUndo={(paymentId, reason) => send({ version: "v2-stage-receipt.reverse.v1", paymentId, reason })}
    onCheckAgain={load} />;
}
