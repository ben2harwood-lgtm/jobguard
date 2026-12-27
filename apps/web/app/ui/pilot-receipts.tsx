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
/** An undo, kept with its own command id until the server answers that id (or lists the payment as undone). */
export type PilotUndoEntry = { commandId: string; paymentId: string; reason: string };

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
  undoUnknown: "We couldn't confirm whether that undo was saved. Send the same undo again to find out: a payment can only be undone once. Nothing else can be recorded until then.",
  undoAgain: "Send the same undo again",
  balanceUpdating: "The amount still owed will show once the payments list has reloaded.",
  cantKeep: "This browser can't keep a note of the payment while it is sent (private browsing or full storage), so nothing was sent. Try again in a normal browser window.",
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

// Outside review rounds 1-3 (26 Dec): the server is the only record of what was saved. Both servers already replay a
// command by its id (0749 record/reverse_practice_customer_receipt and v2_stage_invoice_payment(_reversal) take a lock on
// the command id, then return the saved row for a repeat of the same id and details). So an answer that never arrived is
// settled only by sending that same command again: the server's reply to that id says what happened. Nothing on screen
// (a re-read that doesn't list it, a reload, another panel) can drop it or put a new command in its place.
// A command is kept in session storage BEFORE it is sent; if the browser can't keep it, it isn't sent.
type Kept<T extends { commandId: string }> = { read(): T | null; put(entry: T): "kept" | "taken" | "failed"; clear(commandId: string): void };
function keptStore<T extends { commandId: string }>(name: string, valid: (value: Record<string, unknown>) => boolean): Kept<T> {
  const store = typeof window === "undefined" ? null : (() => { try { return window.sessionStorage; } catch { return null; } })();
  const read = (): T | null => {
    try { const raw = store?.getItem(name); const value = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      return value && typeof value.commandId === "string" && valid(value) ? value as T : null; } catch { return null; }
  };
  return {
    read,
    /** taken: another command (from an earlier panel or a reload) is still waiting for its answer, so this one isn't kept. */
    put(entry) {
      if (!store) return "failed";
      const held = read();
      if (held && held.commandId !== entry.commandId) return "taken";
      try { store.setItem(name, JSON.stringify(entry)); return read()?.commandId === entry.commandId ? "kept" : "failed"; } catch { return "failed"; }
    },
    /** Only the command that is kept can clear itself, so an old panel finishing late can't wipe a newer one. */
    clear(commandId) { try { if (read()?.commandId === commandId) store?.removeItem(name); } catch { /* left kept: safe */ } },
  };
}
const isEntry = (v: Record<string, unknown>) => typeof v.amountPence === "number" && typeof v.paidOn === "string" && typeof v.method === "string" && typeof v.reference === "string";
const isUndo = (v: Record<string, unknown>) => typeof v.paymentId === "string" && typeof v.reason === "string";

/** listVersion: goes up each time the wrapper takes a fresh payments list from the server (a read, or a readable reply to a
 *  command). After any payment or undo that may have changed something, every money action waits until the list has been
 *  read again, so each decision (the overpayment question included) is made against the server's balance. */
export function PilotReceiptPanel({ balancePence, receipts, busy, error, designed, onRecord, onUndo, onCheckAgain, testId, pendingKey, refreshing = false, listVersion = 0 }: {
  balancePence: number; receipts: PilotReceipt[]; busy: boolean; error: string; designed?: boolean | undefined; refreshing?: boolean | undefined;
  onRecord: (entry: PilotReceiptEntry) => Promise<PilotRecordOutcome>; onUndo: (entry: PilotUndoEntry) => Promise<PilotRecordOutcome>;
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
  const store = keptStore<PilotReceiptEntry>(`pilot-receipt-pending:${pendingKey ?? ""}`, isEntry);
  const undoStore = keptStore<PilotUndoEntry>(`pilot-receipt-undo:${pendingKey ?? ""}`, isUndo);
  const [pending, setPending] = React.useState<PilotReceiptEntry | null>(() => store.read());
  const [undoPending, setUndoPending] = React.useState<PilotUndoEntry | null>(() => undoStore.read());
  // The list version at the start of the last command that may have changed the balance: until a newer list arrives,
  // nothing that depends on the balance can be pressed.
  const [writeVersion, setWriteVersion] = React.useState<number | null>(null);
  const closed = React.useRef(false), sending = React.useRef(false), mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const edit = (set: (value: string) => void) => (event: { target: { value: string } }) => { setOver(null); set(event.target.value); };
  // After a payment is saved or undone, the amount box offers what is still owed, and an open "more than is owed" question
  // is dropped (A8.4): it was asked against a balance that has changed.
  const settled = `${receipts.length}:${receipts.filter(r => r.reversed).length}`;
  const recorded = React.useRef(settled);
  React.useEffect(() => {
    if (settled === recorded.current) return;
    recorded.current = settled; setAmount(amountText(balancePence)); setOver(null);
  }, [settled, balancePence]);
  // An undo with no answer is settled by the server's list only when it shows that payment undone (a payment can be undone
  // once, so that is certain). A list that doesn't show it undone proves nothing: the undo may still be on its way.
  const undoneNow = undoPending !== null && receipts.some(r => r.id === undoPending.paymentId && r.reversed);
  React.useEffect(() => { if (undoneNow && undoPending) { undoStore.clear(undoPending.commandId); setUndoPending(null); } });
  const balance = React.useRef(balancePence);
  React.useEffect(() => { if (balance.current !== balancePence) { balance.current = balancePence; setOver(null); } }, [balancePence]);
  const stale = refreshing || (writeVersion !== null && listVersion <= writeVersion);
  const disabled = busy || stale;
  const held = pending !== null || undoPending !== null;
  async function send(entry: PilotReceiptEntry) {
    if (closed.current || sending.current || disabled || undoPending) return;
    const wasPending = pending?.commandId === entry.commandId;
    if (!wasPending) {
      if (pending) return;
      const kept = store.put(entry);
      if (kept === "taken") { setOver(null); setPending(store.read()); return; }
      if (kept === "failed") { setOver(null); setProblem(PILOT_RECEIPT_WORDS.cantKeep); return; }
    }
    sending.current = true; setOver(null); setProblem("");
    const version = listVersion;
    try {
      const outcome = await onRecord(entry);
      // A reply to this command id clears only this command's note, even when this panel has since closed.
      if (outcome === "saved") store.clear(entry.commandId);
      else if (outcome === "refused" && !wasPending) store.clear(entry.commandId);
      if (!mounted.current) return;
      if (outcome === "saved") { setPending(null); closed.current = true; setDone({ amountPence: entry.amountPence, version }); setWriteVersion(version); }
      // A refusal of a resend (a lapsed sign-in, say) doesn't prove the first send saved nothing, so it stays kept.
      else if (outcome === "unknown") { setPending(entry); setWriteVersion(version); }
    } finally { sending.current = false; }
  }
  // Round 2 (A8.4): sending a kept payment again is checked against the balance now (read after it was sent), as a new one is.
  function sendAgain(entry: PilotReceiptEntry) {
    if (disabled) return;
    if (entry.amountPence > balancePence) { setProblem(""); setOver(entry); return; }
    void send(entry);
  }
  function record() {
    if (closed.current || disabled || held) return;
    const amountPence = parseReceiptPounds(amount);
    if (amountPence === null || !isReceiptDate(paidOn) || reference.trim().length < 1 || reference.trim().length > 120) { setProblem(PILOT_RECEIPT_WORDS.invalid); return; }
    // One press, one new command: only an unconfirmed payment is ever sent again, and then exactly as it was.
    const entry = { commandId: crypto.randomUUID(), paidOn, amountPence, method, reference: reference.trim() };
    if (amountPence > balancePence) { setProblem(""); setOver(entry); return; }
    void send(entry);
  }
  function confirmOver(entry: PilotReceiptEntry) {
    // Asked against the balance on screen now; a changed balance has already dropped the question.
    if (disabled || entry.amountPence <= balancePence || over !== entry) { setOver(null); return; }
    void send(entry);
  }
  function another() { if (disabled || held) return; closed.current = false; setDone(null); setProblem(""); }
  async function sendUndo(entry: PilotUndoEntry, wasPending: boolean) {
    if (sending.current) return;
    // Any undo can change what is owed, so the "Recorded" message (and the balance it shows) goes at once.
    sending.current = true; setProblem(""); setUndoing(null); closed.current = false; setDone(null);
    const version = listVersion;
    try {
      const outcome = await onUndo(entry);
      if (outcome === "saved" || (outcome === "refused" && !wasPending)) undoStore.clear(entry.commandId);
      if (!mounted.current) return;
      if (outcome === "saved") { setUndoPending(null); setWriteVersion(version); }
      else if (outcome === "unknown") { setUndoPending(entry); setWriteVersion(version); }
    } finally { sending.current = false; }
  }
  function undo(paymentId: string) {
    if (disabled || held) return;
    if (reason.trim().length < 3 || reason.trim().length > 240) { setProblem(PILOT_RECEIPT_WORDS.reasonInvalid); return; }
    const entry = { commandId: crypto.randomUUID(), paymentId, reason: reason.trim() };
    const kept = undoStore.put(entry);
    if (kept === "taken") { setUndoing(null); setUndoPending(undoStore.read()); return; }
    if (kept === "failed") { setProblem(PILOT_RECEIPT_WORDS.cantKeep); return; }
    void sendUndo(entry, false);
  }
  const checkButton = <button className={designed ? "btn" : undefined} type="button" disabled={busy || refreshing} onClick={() => void onCheckAgain()}>Check the payments again</button>;
  const overGroup = over && <div role="group" aria-label="More than is owed" data-testid="pilot-receipt-overpayment">
    <p>{overpaymentWords(over.amountPence, balancePence)}</p>
    <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => confirmOver(over)}>{`Yes, record ${pounds(over.amountPence)}`}</button>
    <button className={designed ? "btn" : undefined} type="button" onClick={() => setOver(null)}>{pending ? "Not now" : "Change the amount"}</button>
  </div>;
  return <section className="customer-receipts" data-testid={testId ?? "pilot-receipts"} aria-busy={busy}>
    <h4>{PILOT_RECEIPT_WORDS.heading}</h4>
    <p>{PILOT_RECEIPT_WORDS.explain}</p>
    {/* An undo with no answer comes first: it may have changed what is owed, so no "Recorded" or balance shows over it. */}
    {undoPending !== null ? <div role="group" aria-label="Undo not confirmed" data-testid="pilot-receipt-undo-unsure">
      <p role="alert">{PILOT_RECEIPT_WORDS.undoUnknown}</p>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={busy || refreshing} onClick={() => void sendUndo(undoPending, true)}>{PILOT_RECEIPT_WORDS.undoAgain}</button>
      {checkButton}
    </div> : pending ? <div role="group" aria-label="Payment not confirmed" data-testid="pilot-receipt-pending">
      <p role="alert">{pendingWords(pending)}</p>
      <button className={designed ? "btn primary" : "primary"} type="button" disabled={disabled} onClick={() => sendAgain(pending)}>{PILOT_RECEIPT_WORDS.sendAgain}</button>
      {stale && checkButton}
      {overGroup}
    </div> : done !== null ? <div data-testid="pilot-receipt-recorded">
      {/* Round 2 (A8.2): the amount still owed shows only once the list has been read after this payment was saved. */}
      <p role="status"><strong>{`Recorded ${pounds(done.amountPence)}.`}</strong> {listVersion <= done.version ? PILOT_RECEIPT_WORDS.balanceUpdating
        : balancePence > 0 ? `${pounds(balancePence)} is still owed on this invoice.` : "Nothing more is owed on this invoice."}</p>
      <button className={designed ? "btn" : undefined} type="button" disabled={disabled} onClick={another}>{PILOT_RECEIPT_WORDS.another}</button>
      {stale && checkButton}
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
    {!held && done === null && stale && !refreshing && !busy && checkButton}
    <h5>Payments recorded</h5>
    {receipts.length === 0 && <p>No payments recorded yet.</p>}
    {receipts.map(r => <article key={r.id} data-testid="pilot-receipt-row">
      <p>{ukDate(r.paidOn)} · {pounds(r.amountPence)} · {METHODS[r.method] ?? "Other"} · {r.reference}</p>
      {r.reversed ? <p>Undone: {r.reversalReason ?? ""}. This payment no longer counts.</p>
        : undoing === r.id ? <>
          <label>Why you're undoing it<input data-testid="pilot-receipt-undo-reason" maxLength={240} disabled={disabled || held} value={reason} onChange={e => setReason(e.target.value)} /></label>
          <button className={designed ? "btn" : undefined} type="button" disabled={disabled || held} onClick={() => undo(r.id)}>Confirm undo</button>
          <button className={designed ? "btn" : undefined} type="button" disabled={busy} onClick={() => setUndoing(null)}>Keep it</button></>
        : <button className={designed ? "btn" : undefined} type="button" disabled={disabled || held} onClick={() => setUndoing(r.id)}>Undo this payment</button>}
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
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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
    onUndo={entry => send({ version: "v2-stage-receipt.reverse.v1", ...entry })}
    onCheckAgain={load} />;
}
