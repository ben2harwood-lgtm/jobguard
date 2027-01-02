"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePilotMode } from "./pilot-mode";

// CW-47 extras send, V2 pilot only: on a priced extra the customer hasn't answered, the builder can send it to the job's
// saved customer. The first tap shows who it goes to and the exact email; only "Send now" sends. One tap, one email
// per price revision: a repeat, or an old request replayed after a withdrawal, sends nothing. Sending a revision again
// after its link ended is one "Send a new link" tap that names the ended link. No reminders, no automatic or bulk sends.
type Link = { linkId: string; extraId: string; revision: number; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled"; agreedAt: string | null };
type View = { available: boolean; blocked: "CUSTOMER_EMAIL_REQUIRED" | "FIRM_DETAILS_REQUIRED" | null;
  customer: { name: string; email: string | null } | null;
  extra: { id: string; revision: number; state: string; price: string; totalPence: number | null; message: { senderName: string; subject: string; text: string } | null } | null;
  links: Link[] };

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const failures: Record<string, string> = {
  CUSTOMER_EMAIL_REQUIRED: "Add your customer's email first.",
  FIRM_DETAILS_REQUIRED: "Add your firm's email first, so your customer can reply to you.",
  CUSTOMER_LINK_RATE_LIMITED: "You sent a link a moment ago. Wait a minute, then try again.",
  EXTRA_CHANGED: "This extra changed or was answered. Check it, then send again.",
  EXTRA_LINK_ENDED: "This price was sent before and its link has ended. Nothing was sent. Tap Send a new link to email your customer a new one.",
  COMMAND_CONFLICT: "That send didn't match this extra any more. Nothing was sent. Check it, then send again.",
  CUSTOMER_REFUSED: "This extra can't be sent from here now.",
  PILOT_SEND_UNAVAILABLE: "Sending is switched off in the pilot for now.",
};

/** What the builder reads about one extra's newest link. */
export function pilotExtraLinkWords(link: Link | undefined, revision: number, now = Date.now()): string | null {
  if (!link) return null;
  // Outside review BA12-5: an agreement to an older price is never shown against the current one.
  if (link.revision !== revision) return "The price changed since you sent it. Send it again so your customer sees the new price.";
  if (link.agreedAt) return `Your customer agreed to this on ${day(link.agreedAt)}.`;
  if (link.withdrawn || link.delivery === "cancelled") return "Link withdrawn.";
  // Outside review A9.11: an ended link can't be withdrawn, so its words come before the unconfirmed-email words.
  if (Date.parse(link.expiresAt) <= now) return "The link has ended.";
  if (link.delivery === "not_confirmed") return "We couldn't confirm the email left. If your customer didn't get it, withdraw the link and send again.";
  // Outside review BA12-4: an email still being sent is never reported as sent.
  if (link.delivery === "sending") return "The email is still being sent. Check back in a minute.";
  return `Sent ${day(link.sentAt)}. The link works until ${day(link.expiresAt)}.`;
}

/**
 * Outside review BA12-2: the ended link a send of this revision must name. A revision already sent goes again only as
 * "Send a new link" naming its ended link; an old request replayed later names nothing and the server sends nothing.
 */
export function pilotExtraReplaces(link: Link | undefined, revision: number, now = Date.now()): string | null {
  return link && link.revision === revision && !link.agreedAt
    && (link.withdrawn || link.delivery === "cancelled" || Date.parse(link.expiresAt) <= now) ? link.linkId : null;
}

/** Renders nothing outside the V2 pilot (no request is made there). */
export function PilotExtraSend(props: { jobId: string; extraId: string; revision: number; onChanged?: () => void }) {
  return usePilotMode() ? <PilotExtraSendPanel {...props} /> : null;
}

export function PilotExtraSendPanel({ jobId, extraId, revision, onChanged }: { jobId: string; extraId: string; revision: number; onChanged?: () => void }) {
  const [view, setView] = useState<View | null>(null), [open, setOpen] = useState(false), [working, setWorking] = useState<"send" | "withdraw" | null>(null);
  const [status, setStatus] = useState(""), [shown, setShown] = useState<{ recipient: string; totalPence: number; replacesLinkId: string | null } | null>(null);
  /** One id per confirmed send: a retry of the same confirmation repeats it, so the server sends at most once. */
  const commandId = useRef<string | null>(null);
  const busy = working !== null;
  const load = useCallback(async () => {
    const response = await fetch(`/api/jobs/${jobId}/variations/pilot-send?extra=${encodeURIComponent(extraId)}`, { cache: "no-store" });
    const next = response.ok ? await response.json() as View : null;
    setView(next);
    return next;
  }, [jobId, extraId]);
  useEffect(() => { void load().catch(() => setView(null)); }, [load, revision]);
  if (!view) return null;

  async function send() {
    if (busy || !shown) return;
    setWorking("send"); setStatus("Sending…");
    try {
      // Outside review P1: the address and total the panel showed; if either changed, the server sends nothing.
      commandId.current ??= crypto.randomUUID();
      const response = await fetch(`/api/jobs/${jobId}/variations/pilot-send`, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "pilot-extra-send.v1", extraId, revision,
          expectedRecipient: shown.recipient, expectedTotalPence: shown.totalPence, commandId: commandId.current,
          ...(shown.replacesLinkId ? { replacesLinkId: shown.replacesLinkId } : {}) }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string; to?: string; code?: string; confirmed?: boolean };
      if (response.ok) {
        setOpen(false); setShown(null); commandId.current = null;
        setStatus(body.outcome === "already_sent" ? body.confirmed ? `Already sent to ${body.to}. Nothing was sent again.`
            : `A link for ${body.to} was already made, but we couldn't confirm its email left. Nothing was sent again.`
          : body.outcome === "sent" ? `Sent to ${body.to}.` : `We couldn't confirm the email to ${body.to} left. It won't be sent again by itself.`);
      } else {
        if (body.code === "EXTRA_CHANGED" || body.code === "EXTRA_LINK_ENDED" || body.code === "COMMAND_CONFLICT") { setOpen(false); setShown(null); commandId.current = null; }
        setStatus(failures[body.code ?? ""] ?? "The send couldn't be confirmed. Check below before trying again.");
      }
      await load(); onChanged?.();
    } catch { setStatus("The send couldn't be confirmed. Check below before trying again."); await load().catch(() => undefined); }
    finally { setWorking(null); }
  }
  /** Reads the extra and the customer afresh, and pins the address and total the panel then shows. */
  async function openPanel() {
    const fresh = await load().catch(() => null);
    if (!fresh?.available || !fresh.customer?.email || fresh.extra?.totalPence == null) return;
    setShown({ recipient: fresh.customer.email, totalPence: fresh.extra.totalPence,
      replacesLinkId: pilotExtraReplaces(fresh.links.find(item => item.extraId === extraId), revision) });
    commandId.current = null; setOpen(true);
  }
  async function withdraw(linkId: string) {
    if (busy) return;
    setWorking("withdraw"); setStatus("Withdrawing the link…");
    try {
      // Names the link shown here, so a retry can only ever end this link, never a newer one.
      const response = await fetch(`/api/jobs/${jobId}/variations/pilot-send`, { method: "DELETE", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "pilot-extra-withdraw.v1", linkId }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string };
      setStatus(!response.ok ? "The link couldn't be withdrawn. Try again."
        : body.outcome === "already_ended" ? "That link had already ended. Nothing else was changed."
        : "Link withdrawn. Your customer now sees \"ask your builder for a new link\".");
      await load();
    } catch { setStatus("The link couldn't be withdrawn. Try again."); }
    finally { setWorking(null); }
  }

  const link = view.links.find(item => item.extraId === extraId);
  const live = link && !link.withdrawn && !link.agreedAt && link.delivery !== "cancelled" && Date.parse(link.expiresAt) > Date.now();
  const sendable = view.available && view.customer && view.extra?.message && view.extra.state === "priced" && view.extra.revision === revision && !(live && link.revision === revision);
  const words = pilotExtraLinkWords(link, revision), again = pilotExtraReplaces(link, revision) !== null;
  return <div className="pilot-extra-send" data-testid={`pilot-extra-send-${extraId}`}>
    {view.blocked === "CUSTOMER_EMAIL_REQUIRED" && <p>Add your customer's email in Customer and site to send this extra.</p>}
    {view.blocked === "FIRM_DETAILS_REQUIRED" && <p>Add your firm's email in <a href="/firm-details">Your firm's details</a>, so your customer can reply to you.</p>}
    {words && <p role="note">{words}</p>}
    {sendable && !open && <button type="button" disabled={busy} onClick={() => void openPanel()}>{again ? "Send a new link to " : "Send to "}{view.customer!.name || view.customer!.email}</button>}
    {sendable && open && shown && <div aria-label="What your customer gets">
      <p>To: <strong>{view.customer!.name}</strong> · {shown?.recipient}</p>
      <p>From: {view.extra!.message!.senderName}</p>
      <p>Subject: {view.extra!.message!.subject}</p>
      <pre style={{ whiteSpace: "pre-wrap", font: "inherit" }}>{view.extra!.message!.text.replace(LINK_PLACEHOLDER, "[link to this extra]")}</pre>
      <p>The link opens this extra at {view.extra!.price}. Your customer can read it and agree to it. There is no payment on it.</p>
      {shown.replacesLinkId && <p data-testid="pilot-extra-new-link">This emails {view.customer!.name || shown.recipient} a new link to this extra. The old link stays ended.</p>}
      <button type="button" disabled={busy} onClick={() => void send()}>{working === "send" ? "Sending…" : shown.replacesLinkId ? "Email a new link now" : "Send now"}</button>
      <button type="button" disabled={busy} onClick={() => { setOpen(false); commandId.current = null; }}>Not yet</button>
    </div>}
    {live && <button type="button" disabled={busy} onClick={() => void withdraw(link.linkId)}>Withdraw link</button>}
    <p role="status">{status}</p>
  </div>;
}
