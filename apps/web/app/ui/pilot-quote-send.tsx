"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePilotMode } from "./pilot-mode";

// CW-47, V2 pilot only: the builder's Send screen. It shows who the quote goes to (the job's saved customer) and the
// exact email they will get, and sends only on the builder's own "Send now" tap. One tap, one email: a repeat tap,
// retry or refresh finds the live link and sends nothing. No reminders, no automatic or bulk sends.
type LastLink = { linkId: string; reference: string; documentVersion: number; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled"; quoteRevision?: number | null; recipient?: string | null };
type View = { available: boolean; blocked: "CUSTOMER_EMAIL_REQUIRED" | "FIRM_DETAILS_REQUIRED" | null;
  customer: { name: string; email: string | null } | null; firm: { name: string; replyTo: string | null };
  message: { senderName: string; subject: string; text: string } | null; lastLink: LastLink | null;
  quoteRevision: number | null; quoteTotalPence: number | null };
/** What the builder confirmed in the panel: the send carries exactly these, so a newer save or a changed customer is refused.
 * The total is pinned with them (outside review A9.3), so the panel never pairs one version with another version's money. */
export type Shown = { revision: number; recipient: string; totalPence: number | null; replacesLinkId?: string | null };
/** True when the newest link has ended (withdrawn, cancelled or past its date). */
export function linkEnded(last: LastLink | null, now = Date.now()): boolean {
  return !!last && (last.withdrawn || last.delivery === "cancelled" || Date.parse(last.expiresAt) <= now);
}
/**
 * Outside review BA11: the ended link a send for this version must name. A version that was already sent goes again only
 * as "Send a new link" naming that ended link; an old request replayed later names nothing and sends nothing.
 */
export function replacesFor(view: Pick<View, "quoteRevision" | "lastLink" | "customer"> | null, now = Date.now()): string | null {
  const last = view?.lastLink ?? null;
  // Same version to the same address only: a corrected address is a first send of its own.
  return last && linkEnded(last, now) && view!.quoteRevision !== null && last.quoteRevision === view!.quoteRevision
    && !!last.recipient && last.recipient === view!.customer?.email?.toLowerCase() ? last.linkId : null;
}
/** True when a fresh read no longer matches what the open confirmation shows: the panel then closes rather than mix the two. */
export function confirmationStale(shown: Shown, view: Pick<View, "quoteRevision" | "quoteTotalPence" | "customer" | "lastLink"> | null, now = Date.now()): boolean {
  return !view || view.quoteRevision !== shown.revision || view.customer?.email !== shown.recipient || view.quoteTotalPence !== shown.totalPence
    || replacesFor(view, now) !== (shown.replacesLinkId ?? null);
}
/** The version line in the confirmation, from the pinned values only. */
export function confirmationVersionLine(shown: Shown): string {
  return `It sends version ${shown.revision} of your quote${shown.totalPence === null ? "" : `, ${gbp(shown.totalPence)} in total`}. If you change it before you tap Send now, nothing is sent and you can check it again.`;
}

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const gbp = (pence: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(pence / 100);
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const failures: Record<string, string> = {
  CUSTOMER_EMAIL_REQUIRED: "Add your customer's email first.",
  FIRM_DETAILS_REQUIRED: "Add your firm's email first, so your customer can reply to you.",
  CUSTOMER_LINK_RATE_LIMITED: "You sent a link a moment ago. Wait a minute, then try again.",
  QUOTE_CHANGED: "The quote or customer changed. Check it, then send again.",
  COMMAND_CONFLICT: "That send didn't match this quote any more. Nothing was sent. Check it, then send again.",
  CUSTOMER_LINK_ENDED: "This version was sent before and its link has ended. Nothing was sent. Tap Send a new link to email your customer a new one.",
  QUOTE_NOT_ISSUABLE: "This quote isn't ready to send yet. Check every line has a price.",
  JOB_PARTIES_REQUIRED: "Add the customer and site first.",
  PILOT_SEND_UNAVAILABLE: "Sending is switched off in the pilot for now.",
  QUOTE_VAT_REGISTRATION_NEEDED: "Tell us whether you're VAT-registered on the quote, then save and preview it before you send. Nothing was sent.",
  QUOTE_VAT_MODE_CHANGED: "Your VAT answer changed after this quote was saved. Save and preview the quote again, then send. Nothing was sent.",
};

/** Renders nothing outside the V2 pilot (no request is made there). */
export function PilotQuoteSend(props: { jobId: string; disabled?: boolean }) {
  return usePilotMode() ? <PilotQuoteSendPanel {...props} /> : null;
}

export function PilotQuoteSendPanel({ jobId, disabled = false }: { jobId: string; disabled?: boolean }) {
  const [view, setView] = useState<View | null>(null), [open, setOpen] = useState(false), [working, setWorking] = useState<"send" | "withdraw" | null>(null);
  const busy = working !== null;
  const [status, setStatus] = useState(""), commandId = useRef<string | null>(null), [shown, setShown] = useState<Shown | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(`/api/jobs/${jobId}/quotes/pilot-send`, { cache: "no-store" });
    const next = response.ok ? await response.json() as View : null;
    setView(next);
    return next;
  }, [jobId]);
  useEffect(() => { void load().catch(() => setView(null)); }, [load]);
  // Outside review A9.3: any later read (after a failed send, a retry or a refresh) that differs from what the open
  // confirmation shows closes it, so the builder checks the new version and total before sending.
  useEffect(() => {
    if (!open || !shown || !confirmationStale(shown, view)) return;
    setOpen(false); setShown(null); commandId.current = null;
    setStatus("The quote or customer changed. Check it, then send again.");
  }, [open, shown, view]);
  if (!view) return null;

  async function send() {
    if (busy || disabled) return;
    setWorking("send"); setStatus("Sending…");
    try {
      // Outside review P1: send exactly the version and address the panel showed (read when it opened), never a newer one.
      if (!shown) { setStatus("Save the quote first."); return; }
      commandId.current ??= crypto.randomUUID();
      const response = await fetch(`/api/jobs/${jobId}/quotes/pilot-send`, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: "pilot-quote-send.v1", commandId: commandId.current, expectedRevision: shown.revision, expectedRecipient: shown.recipient,
          ...(shown.replacesLinkId ? { replacesLinkId: shown.replacesLinkId } : {}) }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string; to?: string; code?: string; confirmed?: boolean };
      if (response.ok) {
        commandId.current = null; setOpen(false); setShown(null);
        setStatus(body.outcome === "already_sent" ? body.confirmed ? `Already sent to ${body.to}. Nothing was sent again.`
            : `A link for ${body.to} was already made, but we couldn't confirm its email left. Nothing was sent again.`
          : body.outcome === "sent" ? `Sent to ${body.to}.` : `We couldn't confirm the email to ${body.to} left. It won't be sent again by itself.`);
      } else if (body.code === "CUSTOMER_LINK_ENDED") {
        setOpen(false); setShown(null); commandId.current = null;
        setStatus(failures.CUSTOMER_LINK_ENDED!);
      } else {
        if (body.code === "QUOTE_CHANGED" || body.code === "COMMAND_CONFLICT" || body.code === "QUOTE_VAT_REGISTRATION_NEEDED" || body.code === "QUOTE_VAT_MODE_CHANGED") { setOpen(false); setShown(null); commandId.current = null; }
        setStatus(failures[body.code ?? ""] ?? "The send couldn't be confirmed. Check below before trying again.");
      }
      await load();
    } catch { setStatus("The send couldn't be confirmed. Check below before trying again."); await load().catch(() => undefined); }
    finally { setWorking(null); }
  }
  /** Reads the saved quote and customer afresh, and pins what the panel then shows. */
  async function openPanel() {
    const fresh = await load().catch(() => null);
    if (!fresh?.available || !fresh.customer?.email) return;
    if (fresh.quoteRevision === null) { setStatus("Save the quote first."); return; }
    setShown({ revision: fresh.quoteRevision, recipient: fresh.customer.email, totalPence: fresh.quoteTotalPence, replacesLinkId: replacesFor(fresh) });
    commandId.current = null; setOpen(true);
  }
  async function withdraw(linkId: string) {
    if (busy) return;
    setWorking("withdraw"); setStatus("Withdrawing the link…");
    try {
      // Names the link shown here, so a retry can only ever end this link, never a newer one.
      const response = await fetch(`/api/jobs/${jobId}/quotes/pilot-send`, { method: "DELETE", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "pilot-quote-withdraw.v1", linkId }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string };
      setStatus(!response.ok ? "The link couldn't be withdrawn. Try again."
        : body.outcome === "already_ended" ? "That link had already ended. Nothing else was changed."
        : "Link withdrawn. Your customer now sees \"ask your builder for a new link\".");
      await load();
    } catch { setStatus("The link couldn't be withdrawn. Try again."); }
    finally { setWorking(null); }
  }

  const last = view.lastLink, live = last && !linkEnded(last), again = replacesFor(view) !== null;
  const change = <a href="#job-party-details">Change</a>;
  return <section aria-labelledby="pilot-send-title" className="pilot-quote-send">
    <h2 id="pilot-send-title">Send to your customer</h2>
    {view.blocked === "CUSTOMER_EMAIL_REQUIRED" && <p>Add your customer's email in Customer and site to send this quote. {change}</p>}
    {view.blocked === "FIRM_DETAILS_REQUIRED" && <p>Add your firm's email in <a href="/firm-details">Your firm's details</a>, so your customer can reply to you.</p>}
    {last && <p role="note">{last.withdrawn || last.delivery === "cancelled" ? `Link for ${last.reference} withdrawn.`
      : last.delivery === "not_confirmed" ? `We couldn't confirm the email for ${last.reference} left. If your customer didn't get it, withdraw the link and send again.`
      : last.delivery === "sending" ? `The email for ${last.reference} is still being sent. Check back in a minute.`
      : Date.parse(last.expiresAt) <= Date.now() ? `The link for ${last.reference} has ended.`
      : `${last.reference} sent ${day(last.sentAt)}. The link works until ${day(last.expiresAt)}.`}</p>}
    {view.available && view.customer && view.message && !open &&
      <button type="button" disabled={disabled || busy} onClick={() => void openPanel()}>{again ? "Send a new link to " : "Send quote to "}{view.customer.name || view.customer.email}</button>}
    {view.available && view.customer && view.message && open && shown && <div aria-label="What your customer gets">
      <p>To: <strong>{view.customer.name}</strong> · {shown.recipient} {change}</p>
      <p>From: {view.message.senderName} · replies go to {view.firm.replyTo}</p>
      <p>Subject: {view.message.subject}</p>
      <pre style={{ whiteSpace: "pre-wrap", font: "inherit" }}>{view.message.text.replace(LINK_PLACEHOLDER, "[link to your quote]")}</pre>
      <p data-testid="pilot-send-version">{confirmationVersionLine(shown)}</p>
      {shown.replacesLinkId && <p data-testid="pilot-send-new-link">This emails {view.customer.name || shown.recipient} a new link to this version. The old link stays ended.</p>}
      <p>Your customer can read and accept it. There is no payment on it.</p>
      <button type="button" disabled={disabled || busy} onClick={() => void send()}>{working === "send" ? "Sending…" : shown.replacesLinkId ? "Email a new link now" : "Send now"}</button>
      <button type="button" disabled={busy} onClick={() => setOpen(false)}>Not yet</button>
    </div>}
    {live && <button type="button" disabled={busy} onClick={() => void withdraw(last.linkId)}>Withdraw link</button>}
    <p role="status">{status}</p>
  </section>;
}
