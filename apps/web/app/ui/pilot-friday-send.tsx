"use client";
import { useCallback, useEffect, useRef, useState } from "react";

// CW-47 Friday update send, V2 pilot only. The builder's Send first shows who it goes to (the job's saved customer) and
// the exact email; "Send now" records the update and emails ONE link to it. A repeat sends nothing. The newest link can be
// withdrawn by its id. No reminders, no automatic or bulk sends.
type LastLink = { linkId: string; commandId: string; week: string; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled" };
type View = { available: boolean; blocked: "CUSTOMER_EMAIL_REQUIRED" | "FIRM_DETAILS_REQUIRED" | null;
  customer: { name: string; email: string | null } | null; message: { senderName: string; subject: string; text: string } | null;
  lastLink: LastLink | null };

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export type SentUpdate = { commandId: string; sentAt: string };
/** Whether this sent update still needs its link: no link yet, or only an older update's. A link for another update
 * made after this one was sent means a newer update replaced it, so offering this one again would end the newer link. */
export function pilotFridayNeedsLink(link: LastLink | null, sent: SentUpdate | null): boolean {
  return !!sent && (!link || (link.commandId !== sent.commandId && Date.parse(link.sentAt) < Date.parse(sent.sentAt)));
}
/** Outside review P1: this update's own link was withdrawn or has ended, and no newer update has a link since, so the
 * builder may deliberately send a new link for it (2364 issues one only when no live link exists for this update). */
export function pilotFridayCanReplace(link: LastLink | null, sent: SentUpdate | null, now = Date.now()): boolean {
  return !!sent && !!link && link.commandId === sent.commandId
    && (link.withdrawn || link.delivery === "cancelled" || Date.parse(link.expiresAt) <= now);
}
/** What the builder reads about this week's link. */
export function pilotFridayLinkWords(link: LastLink | null, sent: SentUpdate | null, now = Date.now()): string | null {
  if (!sent) return null;
  if (pilotFridayNeedsLink(link, sent)) return "The update is saved, but the email to your customer wasn't sent. Send the link below.";
  if (!link || link.commandId !== sent.commandId) return "You've sent a newer update since. Its link replaced this one.";
  if (link.withdrawn || link.delivery === "cancelled") return "Link withdrawn. You can send your customer a new link below.";
  // Outside review A9.11: an ended link can't be withdrawn, so its words come before the unconfirmed-email words.
  if (Date.parse(link.expiresAt) <= now) return "The link has ended. You can send your customer a new link below.";
  // Outside review BA13-3: an email still on its way is never reported as sent.
  if (link.delivery === "sending") return "Sending the email to your customer. Reload in a moment to check it left.";
  if (link.delivery === "not_confirmed") return "We couldn't confirm the email left. If your customer didn't get it, withdraw the link and send it again.";
  return `Emailed ${day(link.sentAt)}. The link works until ${day(link.expiresAt)}.`;
}

export function PilotFridaySend({ jobId, week, sent, disabled, send }: { jobId: string; week: string; sent: SentUpdate | null;
  disabled: boolean; send: (expectedRecipient: string) => Promise<string | null> }) {
  const [view, setView] = useState<View | null>(null), [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [status, setStatus] = useState("");
  const url = `/api/jobs/${jobId}/friday-update/pilot-link`;
  // Outside review BA13-2: "Send a new link" is its own send, with its own id, kept across a retry of the same tap.
  const replaceSendId = useRef<string | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(`${url}?week=${week}`, { cache: "no-store" });
    setView(response.ok ? await response.json() as View : null);
  }, [url, week]);
  const sentCommandId = sent?.commandId ?? null;
  useEffect(() => { void load().catch(() => setView(null)); }, [load, sentCommandId]);
  if (!view) return null;

  // Outside review BA13-1: every send carries the address the builder was shown; the server refuses any other.
  async function emailLink(commandId: string, expectedRecipient: string, replace: { sendId: string; linkId: string } | null = null) {
    const response = await fetch(url, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: "pilot-friday-link.v1", commandId, expectedRecipient,
        ...(replace ? { sendId: replace.sendId, replacesLinkId: replace.linkId } : {}) }) });
    const body = await response.json().catch(() => ({})) as { outcome?: string; to?: string; code?: string; confirmed?: boolean };
    if (response.ok || (response.status < 500 && body.code !== "CUSTOMER_LINK_RATE_LIMITED")) replaceSendId.current = null;
    setStatus(!response.ok ? (body.code === "CUSTOMER_LINK_RATE_LIMITED" ? "You sent a link a moment ago. Wait a minute, then send the link again."
      : body.code === "FRIDAY_CHANGED" ? "You've sent a newer update since, or your customer's email changed. Nothing was sent; reload to see the latest."
      : body.code === "FRIDAY_LINK_ENDED" ? "This update's link has ended. Nothing was sent. Tap Send a new link to email your customer a new one."
      : body.code === "COMMAND_CONFLICT" ? "That send didn't match this update any more. Nothing was sent; reload to see the latest."
      : "The email couldn't be confirmed. Check below before trying again.")
      : body.outcome === "already_sent" ? body.confirmed ? `Already emailed to ${body.to}. Nothing was sent again.`
        : `A link for ${body.to} was already made, but we couldn't confirm its email left. Nothing was sent again.`
      : body.outcome === "sent" ? `Emailed to ${body.to}.` : `We couldn't confirm the email to ${body.to} left. It won't be sent again by itself.`);
  }
  async function sendNow() {
    const to = view?.customer?.email;
    if (busy || !to) return;
    setBusy(true); setStatus("Sending…");
    try {
      const commandId = await send(to);
      if (!commandId) { setStatus(""); return; }
      setOpen(false);
      await emailLink(commandId, to);
    } catch { setStatus("The email couldn't be confirmed. Check below before trying again."); }
    finally { await load().catch(() => undefined); setBusy(false); }
  }
  /** The first email for this update (its own command id), when the Send recorded it but the link never went out. */
  async function retry() {
    const to = view?.customer?.email;
    if (busy || !sentCommandId || !to) return;
    setBusy(true);
    try { await emailLink(sentCommandId, to); } finally { await load().catch(() => undefined); setBusy(false); }
  }
  /** "Send a new link": a new send naming the ended link it replaces. */
  async function replace(linkId: string) {
    const to = view?.customer?.email;
    if (busy || !sentCommandId || !to) return;
    setBusy(true);
    replaceSendId.current ??= crypto.randomUUID();
    try { await emailLink(sentCommandId, to, { sendId: replaceSendId.current, linkId }); }
    catch { setStatus("The email couldn't be confirmed. Check below before trying again."); }
    finally { await load().catch(() => undefined); setBusy(false); }
  }
  async function withdraw(linkId: string) {
    if (busy) return;
    setBusy(true); setStatus("Withdrawing the link…");
    try {
      const response = await fetch(url, { method: "DELETE", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: "pilot-friday-withdraw.v1", linkId }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string };
      setStatus(!response.ok ? "The link couldn't be withdrawn. Try again." : body.outcome === "already_ended" ? "That link had already ended. Nothing else was changed."
        : "Link withdrawn. Your customer now sees \"ask your builder for a new link\".");
    } catch { setStatus("The link couldn't be withdrawn. Try again."); }
    finally { await load().catch(() => undefined); setBusy(false); }
  }
  // While a tap is being handled the panel's own status line speaks; the link words wait for the fresh read.
  const last = view.lastLink, words = busy ? null : pilotFridayLinkWords(last, sent), needsLink = pilotFridayNeedsLink(last, sent);
  const canReplace = pilotFridayCanReplace(last, sent);
  const live = last && last.commandId === sentCommandId && !last.withdrawn && last.delivery !== "cancelled" && Date.parse(last.expiresAt) > Date.now();
  return <div className="form" data-testid="pilot-friday-send">
    {view.blocked === "CUSTOMER_EMAIL_REQUIRED" && <p>Add your customer's email in Customer and site to send this update.</p>}
    {view.blocked === "FIRM_DETAILS_REQUIRED" && <p>Add your firm's email in <a href="/firm-details">Your firm's details</a>, so your customer can reply to you.</p>}
    {words && <p role="note">{words}</p>}
    {!sentCommandId && view.available && view.customer && view.message && !open &&
      <button className="btn primary" disabled={disabled || busy} onClick={() => setOpen(true)}>Send update to {view.customer.name || view.customer.email}</button>}
    {!sentCommandId && view.available && view.customer && view.message && open && <div aria-label="What your customer gets">
      <p>To: <strong>{view.customer.name}</strong> · {view.customer.email}</p>
      <p>From: {view.message.senderName}</p>
      <p>Subject: {view.message.subject}</p>
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", font: "inherit" }}>{view.message.text.replace(LINK_PLACEHOLDER, "[link to this update]")}</pre>
      <p>The link opens this week's update as you see it here. There is no payment on it.</p>
      <div className="form-actions">
        <button className="btn primary" disabled={disabled || busy} onClick={() => void sendNow()}>{busy ? "Sending…" : "Send now"}</button>
        <button className="btn" disabled={busy} onClick={() => setOpen(false)}>Not yet</button>
      </div>
    </div>}
    {needsLink && !busy && view.available &&
      <button className="btn primary" disabled={busy} onClick={() => void retry()}>Email the link to {view.customer?.name || view.customer?.email}</button>}
    {canReplace && last && !busy && view.available &&
      <button className="btn primary" disabled={busy} onClick={() => void replace(last.linkId)}>Send a new link to {view.customer?.name || view.customer?.email}</button>}
    {live && <button className="btn" disabled={busy} onClick={() => void withdraw(last.linkId)}>Withdraw link</button>}
    <p role="status">{status}</p>
  </div>;
}
