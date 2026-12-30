"use client";
import * as React from "react";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { parseReceiptPounds, pilotStageCreditPreviewV1, pilotStageCreditsViewV1, type PilotStageCreditPreview,
  type PilotStageCreditsView } from "@jobguard/api/customer-invoice-contracts";
import { INVOICE_CHANGED_EVENT, notifyInvoiceChanged } from "./customer-payment-status";

// CREDIT-NOTE B (2373). A builder who made a mistake on an issued deposit or stage invoice takes an amount off it with a
// credit note. The invoice stays as it was issued; the credit note names it, the reason and what is taken off. The
// builder sees the figures (VAT included) before anything is issued. Only what is true of the app: no advice.

type Stage = PilotStageCreditsView["stageInvoices"][number];
const pounds = (pence: number | string) => `£${(Number(pence) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const STAGE_CREDIT_WORDS = {
  open: "Correct this invoice with a credit note",
  explain: (number: string) => `A credit note takes an amount off invoice ${number}. The invoice itself stays as it was issued.`,
  amount: (vat: boolean) => vat ? "Amount to take off, before any VAT (£)" : "Amount to take off (£)",
  reason: "Why it's being corrected",
  amountNeeded: "Enter the amount to take off in pounds and pence, for example 100.00.",
  reasonNeeded: "Say why the invoice is being corrected, so the credit note can show it.",
  afterFinal: "The final invoice for this job is already issued, and it took this invoice off. So this invoice can't be credited any more. The final invoice has its own credit note.",
  tooMuch: "That's more than is left to credit on this invoice. Enter a smaller amount.",
  changed: "This invoice changed since the preview. Preview the credit note again.",
  fullyCredited: "This invoice has been credited in full.",
  noCopy: "This invoice was issued before Complete Works kept a copy of it, so a credit note for it can't be made here. Contact Complete Works if it needs correcting.",
  limit: "This invoice already has 19 credit notes. One invoice can have 20, so the last one must take off everything that's left.",
  previewFailed: "The credit note preview couldn't be worked out. Nothing was issued. Check the amount and try again.",
  unconfirmed: "Complete Works couldn't tell whether the credit note was issued. Press Issue again: it won't issue it twice.",
  refused: "The credit note wasn't issued. Reload the page to see the saved credit notes before trying again.",
  loadFailed: "The credit notes for this invoice couldn't load. Reload the page to try again.",
  overpaid: (pence: string) => `The customer has paid ${pounds(pence)} more than this invoice now comes to. Pay it back to them yourself: Complete Works doesn't move money.`,
} as const;

/** The plain words for a refused preview or issue (the server's own reason first, when it gives one). */
export function stageCreditRefusal(body: { code?: unknown; reason?: unknown } | null, fallback: string): string {
  if (typeof body?.reason === "string" && body.reason) return body.reason;
  switch (body?.code) {
    case "STAGE_CREDIT_AFTER_FINAL": return STAGE_CREDIT_WORDS.afterFinal;
    case "CREDIT_EXCEEDS_AVAILABLE_AMOUNT": return STAGE_CREDIT_WORDS.tooMuch;
    case "STAGE_CREDIT_VAT_CHANGED": return STAGE_CREDIT_WORDS.changed;
    case "STAGE_CREDIT_LIMIT": return STAGE_CREDIT_WORDS.limit;
    case "STAGE_CREDIT_NO_COPY": return STAGE_CREDIT_WORDS.noCopy;
    default: return fallback;
  }
}

/** What is left to credit on a stage invoice, before VAT. */
export const leftToCredit = (stage: Pick<Stage, "netPence" | "creditedNetPence">) => Number(stage.netPence) - Number(stage.creditedNetPence);

export function PilotStageCreditNotes({ jobId, stageInvoiceId, designed = false, onChanged }: { jobId: string; stageInvoiceId: string;
  designed?: boolean; onChanged: () => void }) {
  const [view, setView] = React.useState<{ stage: Stage; finalIssued: boolean } | null>(null);
  const [error, setError] = React.useState(""), [open, setOpen] = React.useState(false), [busy, setBusy] = React.useState(false);
  const [amount, setAmount] = React.useState(""), [reason, setReason] = React.useState("");
  const [preview, setPreview] = React.useState<PilotStageCreditPreview | null>(null);
  // One command id per credit the builder saw: pressing Issue again after an unknown answer re-sends the same one, and the
  // server replays it rather than issue a second credit note.
  const pending = React.useRef<{ commandId: string; body: string } | null>(null);
  const sequence = React.useRef(0);
  // Codex BC1/BA3 P2: each edit of the amount or reason moves this on, so a preview asked for before it is dropped.
  const edits = React.useRef(0);
  // Codex BC1/BA3 P1: while the invoice is read again after a change elsewhere (a receipt recorded or undone), the
  // refund line isn't shown, so an old figure never tells the builder to pay money back.
  const [refreshing, setRefreshing] = React.useState(false);
  const base = `/api/jobs/${jobId}/stage-invoices`;
  const take = React.useCallback((raw: unknown) => {
    const parsed = pilotStageCreditsViewV1.parse(raw);
    const stage = parsed.stageInvoices.find(s => s.id === stageInvoiceId);
    if (!stage) throw new Error("STAGE_INVOICE_MISSING");
    return { stage, finalIssued: parsed.finalInvoice !== null };
  }, [stageInvoiceId]);
  const load = React.useCallback(async () => {
    const current = ++sequence.current;
    try {
      const response = await fetch(base, { cache: "no-store" });
      if (!response.ok) throw new Error("UNAVAILABLE");
      const next = take(await response.json());
      if (current === sequence.current) { setView(next); setRefreshing(false); }
    } catch { if (current === sequence.current) setError(STAGE_CREDIT_WORDS.loadFailed); }
  }, [base, take]);
  React.useEffect(() => { void load(); return () => { sequence.current++; }; }, [load]);
  // Codex BC1/BA3 P1: a receipt recorded or undone on this job (or any other invoice change) reads the invoice again.
  React.useEffect(() => {
    const refresh = () => { setRefreshing(true); void load(); };
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ jobId?: string }>).detail?.jobId === jobId) refresh();
    };
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener(INVOICE_CHANGED_EVENT, changed);
    window.addEventListener("focus", refresh);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener(INVOICE_CHANGED_EVENT, changed);
      window.removeEventListener("focus", refresh);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    };
  }, [jobId, load]);

  async function makePreview() {
    const netPence = parseReceiptPounds(amount);
    if (netPence === null || netPence <= 0) { setError(STAGE_CREDIT_WORDS.amountNeeded); return; }
    if (reason.trim().length < 3) { setError(STAGE_CREDIT_WORDS.reasonNeeded); return; }
    setBusy(true); setError(""); setPreview(null);
    const asked = edits.current;
    try {
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-stage-invoice.credit-preview.v1", stageInvoiceId, netPence }) });
      const body = await response.json().catch(() => null);
      if (asked !== edits.current) return;
      if (response.ok) setPreview(pilotStageCreditPreviewV1.parse(body));
      else setError(stageCreditRefusal(body, STAGE_CREDIT_WORDS.previewFailed));
    } catch { if (asked === edits.current) setError(STAGE_CREDIT_WORDS.previewFailed); }
    finally { setBusy(false); }
  }

  async function issue() {
    if (!preview || busy) return;
    const command = { version: "v2-stage-invoice.credit.v1", stageInvoiceId, netPence: Number(preview.netPence),
      taxPence: Number(preview.taxPence), reason: reason.trim() };
    const fingerprint = JSON.stringify(command);
    const commandId = pending.current?.body === fingerprint ? pending.current.commandId : crypto.randomUUID();
    pending.current = { commandId, body: fingerprint };
    setBusy(true); setError("");
    try {
      const response = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...command, commandId }) });
      const body = await response.json().catch(() => null);
      if (response.ok) {
        // Codex BC1/BA3 P1: the command is kept until the answer is read in full. An answer that can't be read leaves
        // it in place, so pressing Issue again re-sends the same command and the server replays the one credit note.
        let next: ReturnType<typeof take>;
        try { next = take(body); } catch { setError(STAGE_CREDIT_WORDS.unconfirmed); notifyInvoiceChanged(jobId); return; }
        pending.current = null;
        setView(next); setPreview(null); setAmount(""); setReason(""); setOpen(false);
        notifyInvoiceChanged(jobId); onChanged(); return;
      }
      if (response.status >= 500) { setError(STAGE_CREDIT_WORDS.unconfirmed); return; }
      pending.current = null; setPreview(null);
      setError(stageCreditRefusal(body, STAGE_CREDIT_WORDS.refused)); void load();
    } catch { setError(STAGE_CREDIT_WORDS.unconfirmed); }
    finally { setBusy(false); }
  }

  if (!view) return error ? <p role="alert">{error}</p> : null;
  const { stage, finalIssued } = view;
  const vat = stage.vatNumber !== null;
  const left = leftToCredit(stage);
  const btn = designed ? "btn" : undefined;
  return <section aria-label={`Credit notes for invoice ${stage.number}`} data-testid="pilot-stage-credit-notes">
    {stage.credits.map(credit => <article key={credit.id} data-testid="pilot-stage-credit-note"><h4>Credit note {credit.number}</h4>
      <p>Takes an amount off invoice {stage.number}. Reason: {credit.reason}</p>
      <p>Total credited <span data-testid="pilot-stage-credit-total">{pounds(credit.totalPence)}</span></p>
      {credit.paper && <a className={btn} href={`/api/jobs/${jobId}/stage-invoices/${credit.id}/pdf`} download={`Credit note ${credit.number}.pdf`}>Download credit note PDF</a>}
    </article>)}
    {!refreshing && Number(stage.creditPence) > 0 && <p data-testid="pilot-stage-customer-credit">{STAGE_CREDIT_WORDS.overpaid(stage.creditPence)}</p>}
    {finalIssued ? <p data-testid="pilot-stage-credit-after-final">{STAGE_CREDIT_WORDS.afterFinal}</p>
    : left <= 0 ? <p data-testid="pilot-stage-credit-full">{STAGE_CREDIT_WORDS.fullyCredited}</p>
    : !stage.creditable ? <p data-testid="pilot-stage-credit-no-copy">{STAGE_CREDIT_WORDS.noCopy}</p>
    : !open ? <button type="button" className={btn} onClick={() => { setOpen(true); setError(""); }}>{STAGE_CREDIT_WORDS.open}</button>
    : <div><p>{STAGE_CREDIT_WORDS.explain(stage.number)}</p>
      <p data-testid="pilot-stage-credit-left">Left to credit on this invoice: {pounds(left)}{vat ? " before VAT" : ""}</p>
      <label>{STAGE_CREDIT_WORDS.amount(vat)}<input data-testid="pilot-stage-credit-net" inputMode="decimal" value={amount}
        disabled={busy} onChange={event => { edits.current++; setAmount(event.target.value); setPreview(null); }}/></label>
      <label>{STAGE_CREDIT_WORDS.reason}<input data-testid="pilot-stage-credit-reason" maxLength={240} value={reason}
        disabled={busy} onChange={event => { edits.current++; setReason(event.target.value); setPreview(null); }}/></label>
      <button type="button" className={btn} disabled={busy} onClick={() => void makePreview()}>Preview the credit note</button>
      <button type="button" className={btn} disabled={busy} onClick={() => { setOpen(false); setPreview(null); setError(""); }}>Cancel</button>
      {preview && <section aria-label="Credit note preview" data-testid="pilot-stage-credit-preview"><p>Credit note for invoice {preview.invoiceNumber}</p><dl>
        {vat && <><div><dt>Taken off, before VAT</dt><dd>{pounds(preview.netPence)}</dd></div>
          <div><dt>VAT taken off</dt><dd>{pounds(preview.taxPence)}</dd></div></>}
        <div><dt>Total credited</dt><dd data-testid="pilot-stage-credit-preview-total">{pounds(preview.totalPence)}</dd></div></dl>
        <button type="button" className={designed ? "btn primary" : "primary"} disabled={busy} onClick={() => void issue()}>Issue this credit note</button>
      </section>}
    </div>}
    {busy && <p role="status">Working on it. Wait for the saved result before continuing.</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
