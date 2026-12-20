"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { normaliseVatNumber } from "@jobguard/core";
import { notifyInvoiceChanged } from "./customer-payment-status";

/**
 * Q133/Q150, V2 only: the Money screen's way to issue the final invoice. On V2 an invoice is issued only through the
 * VAT check (main's lock-bound issue button is refused there), so this panel collects what the check needs: the
 * firm's VAT registration, its invoice number run and the builder's standard-rated answers, then sends one
 * v2-final-invoice.issue.v1 command. Outside V2 the registration route answers 404 and the panel shows nothing.
 */
type Registration = { revision: number; registered: boolean; vatNumber: string | null } | null;
type Run = { prefix: string; nextNumber: number; highestIssued: number; revision: number } | null;
type Answers = { customer: "private" | "business" | "landlord_or_developer";
  property: "existing_home" | "new_build" | "empty_two_years" | "conversion" | "not_a_home"; energySavingInstall: boolean; retentionHeld: boolean };
export type LockedRevision = { id: string; sourceHash: string };

const REGISTRATION = "/api/v2-backend/firm/vat-registration";
const RUN = "/api/v2-backend/firm/invoice-number-run";
const tap = { minHeight: 44, minWidth: 44 } as const;
const today = () => new Date().toISOString().slice(0, 10);
export const V2_ISSUE_UNCONFIRMED = "Complete Works couldn't tell whether the invoice was issued. Press Issue again: it won't issue it twice.";

/** The issue command for the locked account and these answers. The VAT number shown is the firm's own, as saved. */
export function v2IssueCommand(commandId: string, locked: LockedRevision, vatNumber: string, answers: Answers, issuedOn = today()) {
  return { version: "v2-final-invoice.issue.v1",
    issue: { version: "lock-bound-invoice.issue.v1", commandId, finalAccountRevisionId: locked.id, expectedSourceHash: locked.sourceHash,
      invoiceKind: "final", recipient: "practice-customer@example.invalid", issuedOn },
    checklist: { version: "v2-vat-checklist.v1", vatNumberShown: vatNumber, ...answers } };
}

/** A refusal's plain words: the server's own reason when it gives one, otherwise a short fallback. */
export function v2IssueRefusal(body: { code?: string; reason?: string } | null): string {
  if (body?.reason) return body.reason;
  switch (body?.code) {
    case "INVOICE_NUMBER_RUN_REQUIRED": return "Set your invoice numbers first. Nothing was issued.";
    case "FINAL_INVOICE_ALREADY_ISSUED": return "This final invoice has already been issued.";
    case "STALE_REVISION": case "STALE_FINAL_ACCOUNT_AUTHORIZATION": case "STALE_OR_BLOCKED_FINAL_ACCOUNT":
      return "The final account changed. Rebuild it before issuing this invoice.";
    case "FINAL_CHECK_NOT_COMPLETE": return "Complete Works' final check is still running.";
    default: return "Complete Works refused this invoice. Nothing was issued. Check the saved account and try again.";
  }
}

export function V2InvoiceIssue({ jobId, locked, blocked, onV2 }: { jobId: string; locked: LockedRevision | null; blocked: boolean;
  onV2?: (v2: boolean) => void }) {
  const [state, setState] = useState<{ registration: Registration; run: Run } | "loading" | "not_v2" | "not_owner" | "failed">("loading");
  const [answers, setAnswers] = useState<Answers>({ customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false });
  const [vatText, setVatText] = useState(""), [prefix, setPrefix] = useState(""), [next, setNext] = useState("1");
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false), [issued, setIssued] = useState(false);
  // One command per issue, kept until its answer is read, so a retry after a lost answer replays instead of issuing twice.
  const pending = useRef<{ commandId: string; body: string } | null>(null);
  const load = useCallback(async () => {
    try {
      const [registration, run] = await Promise.all([fetch(REGISTRATION, { cache: "no-store" }), fetch(RUN, { cache: "no-store" })]);
      if (registration.status === 404) { setState("not_v2"); onV2?.(false); return; }
      onV2?.(true);
      if (registration.status === 401 || registration.status === 403) { setState("not_owner"); return; }
      if (!registration.ok || !run.ok) { setState("failed"); return; }
      setState({ registration: (await registration.json()).registration ?? null, run: (await run.json()).run ?? null });
    } catch { setState("failed"); }
  }, [onV2]);
  useEffect(() => { void load(); }, [load, jobId]);
  if (state === "loading" || state === "not_v2") return null;
  if (state === "not_owner") return <p>Only the builder who owns the firm can issue invoices.</p>;
  if (state === "failed") return <div role="alert"><p>Your VAT and invoice number settings could not load.</p>
    <button className="btn" style={tap} type="button" onClick={() => void load()}>Try again</button></div>;
  const { registration, run } = state;
  const post = async (path: string, body: unknown) => {
    setBusy(true); setMessage("");
    try {
      const response = await fetch(path, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => null) as { code?: string; reason?: string } | null;
      return { ok: response.ok, status: response.status, data };
    } catch { return { ok: false, status: 0, data: null }; }
    finally { setBusy(false); }
  };
  const register = async () => {
    const number = normaliseVatNumber(vatText);
    if (!number) { setMessage("Enter a UK VAT number: GB and 9 or 12 digits."); return; }
    const answer = await post(REGISTRATION, { version: "v2-vat-registration.v1", commandId: crypto.randomUUID(),
      expectedRevision: registration?.revision ?? 0, registered: true, vatNumber: number });
    if (!answer.ok) setMessage(answer.status === 409 ? "Your VAT details changed in another window. Here they are now." : "Your VAT number wasn't saved. Try again.");
    await load();
  };
  const setRun = async () => {
    const nextNumber = Number(next);
    if (!/^[A-Z0-9]{1,10}$/u.test(prefix) || !Number.isInteger(nextNumber) || nextNumber < 1 || nextNumber > 999_999_999) {
      setMessage("Enter a prefix of up to 10 capital letters or digits, and a next number from 1 to 999999999."); return;
    }
    const answer = await post(RUN, { version: "v2-invoice-number-run.v1", commandId: crypto.randomUUID(), expectedRevision: run?.revision ?? 0,
      prefix, nextNumber });
    if (!answer.ok) setMessage(answer.data?.code === "PREFIX_UNAVAILABLE" ? "That prefix can't be used. Choose another." : "Your invoice numbers weren't saved. Try again.");
    await load();
  };
  const issue = async () => {
    if (!locked || !registration?.vatNumber) return;
    const draft = v2IssueCommand("", locked, registration.vatNumber, answers);
    const fingerprint = JSON.stringify(draft);
    const commandId = pending.current?.body === fingerprint ? pending.current.commandId : crypto.randomUUID();
    pending.current = { commandId, body: fingerprint };
    const answer = await post(`/api/jobs/${encodeURIComponent(jobId)}/close-out/account`, v2IssueCommand(commandId, locked, registration.vatNumber, answers, draft.issue.issuedOn));
    if (answer.ok) { pending.current = null; setIssued(true); setMessage("Invoice issued."); notifyInvoiceChanged(jobId); return; }
    if (answer.status === 0 || answer.status >= 500) { setMessage(V2_ISSUE_UNCONFIRMED); return; }
    pending.current = null;
    setMessage(v2IssueRefusal(answer.data));
  };
  const set = <K extends keyof Answers>(key: K, value: Answers[K]) => setAnswers(current => ({ ...current, [key]: value }));
  return <section data-testid="v2-invoice-issue" aria-label="Issue the final invoice">
    <h3>Issue the final invoice</h3>
    {!registration?.registered ? <form className="form" onSubmit={event => { event.preventDefault(); void register(); }}>
      <p>Complete Works issues invoices that show 20% VAT. Add your VAT number first. If you aren&apos;t VAT-registered, Complete Works can&apos;t issue this invoice yet.</p>
      <label>Your VAT number<input style={tap} value={vatText} onChange={event => setVatText(event.target.value)} placeholder="GB123456789"/></label>
      <button className="btn" style={tap} type="submit" disabled={busy}>Save VAT number</button>
    </form>
    : !run ? <form className="form" onSubmit={event => { event.preventDefault(); void setRun(); }}>
      <p>Set how your invoices are numbered. Numbers only go up.</p>
      <label>Prefix<input style={tap} value={prefix} onChange={event => setPrefix(event.target.value.toUpperCase())} placeholder="INV"/></label>
      <label>Next number<input style={tap} inputMode="numeric" value={next} onChange={event => setNext(event.target.value)}/></label>
      <button className="btn" style={tap} type="submit" disabled={busy}>Save invoice numbers</button>
    </form>
    : <form className="form" onSubmit={event => { event.preventDefault(); void issue(); }}>
      <p>Your VAT number: <strong>{registration.vatNumber}</strong>. Next invoice number: <strong>{run.prefix}-{run.nextNumber}</strong>.</p>
      <label>Who is the customer?<select style={tap} value={answers.customer} onChange={event => set("customer", event.target.value as Answers["customer"])}>
        <option value="private">A private person</option><option value="business">A business</option>
        <option value="landlord_or_developer">A landlord or developer</option></select></label>
      <label>What is the property?<select style={tap} value={answers.property} onChange={event => set("property", event.target.value as Answers["property"])}>
        <option value="existing_home">An existing home</option><option value="new_build">A new build</option>
        <option value="empty_two_years">A home empty for two years or more</option><option value="conversion">A conversion</option>
        <option value="not_a_home">Not a home</option></select></label>
      <label><input type="checkbox" checked={answers.energySavingInstall} onChange={event => set("energySavingInstall", event.target.checked)}/> The work installs energy-saving materials</label>
      <label><input type="checkbox" checked={answers.retentionHeld} onChange={event => set("retentionHeld", event.target.checked)}/> The customer is holding back retention money</label>
      <button className="btn primary" style={tap} type="submit" disabled={busy || blocked || !locked || issued}>Issue final invoice</button>
      {!locked && <p>Lock the final account before issuing.</p>}
    </form>}
    {busy && <p role="status">Saving. Wait for the result before continuing.</p>}
    {message && <p role={message === "Invoice issued." ? "status" : "alert"}>{message}</p>}
  </section>;
}
