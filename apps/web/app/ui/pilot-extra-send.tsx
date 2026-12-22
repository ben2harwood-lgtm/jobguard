"use client";
import { useCallback, useEffect, useState } from "react";
import { usePilotMode } from "./pilot-mode";

// CW-47 extras send, V2 pilot only: on a priced extra the customer hasn't answered, the builder can send it to the job's
// saved customer. The first tap shows who it goes to and the exact email; only "Send now" sends. One tap, one email
// per price revision: a repeat finds the live link and sends nothing. No reminders, no automatic or bulk sends.
type Link = { linkId: string; extraId: string; revision: number; sentAt: string; expiresAt: string; withdrawn: boolean;
  delivery: "sending" | "sent" | "not_confirmed" | "cancelled"; agreedAt: string | null };
type View = { available: boolean; blocked: "CUSTOMER_EMAIL_REQUIRED" | "FIRM_DETAILS_REQUIRED" | null;
  customer: { name: string; email: string | null } | null;
  extra: { id: string; revision: number; state: string; price: string; message: { senderName: string; subject: string; text: string } | null } | null;
  links: Link[] };

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const failures: Record<string, string> = {
  CUSTOMER_EMAIL_REQUIRED: "Add your customer's email first.",
  FIRM_DETAILS_REQUIRED: "Add your firm's email first, so your customer can reply to you.",
  CUSTOMER_LINK_RATE_LIMITED: "You sent a link a moment ago. Wait a minute, then try again.",
  EXTRA_CHANGED: "This extra changed or was answered. Check it, then send again.",
  CUSTOMER_REFUSED: "This extra can't be sent from here now.",
  PILOT_SEND_UNAVAILABLE: "Sending is switched off in the pilot for now.",
};

/** What the builder reads about one extra's newest link. */
export function pilotExtraLinkWords(link: Link | undefined, revision: number, now = Date.now()): string | null {
  if (!link) return null;
  if (link.agreedAt) return `Your customer agreed to this on ${day(link.agreedAt)}.`;
  if (link.withdrawn || link.delivery === "cancelled") return "Link withdrawn.";
  if (link.revision !== revision) return "The price changed since you sent it. Send it again so your customer sees the new price.";
  if (link.delivery === "not_confirmed") return "We couldn't confirm the email left. If your customer didn't get it, withdraw the link and send again.";
  if (Date.parse(link.expiresAt) <= now) return "The link has ended.";
  return `Sent ${day(link.sentAt)}. The link works until ${day(link.expiresAt)}.`;
}

/** Renders nothing outside the V2 pilot (no request is made there). */
export function PilotExtraSend(props: { jobId: string; extraId: string; revision: number; onChanged?: () => void }) {
  return usePilotMode() ? <PilotExtraSendPanel {...props} /> : null;
}

export function PilotExtraSendPanel({ jobId, extraId, revision, onChanged }: { jobId: string; extraId: string; revision: number; onChanged?: () => void }) {
  const [view, setView] = useState<View | null>(null), [open, setOpen] = useState(false), [working, setWorking] = useState<"send" | "withdraw" | null>(null);
  const [status, setStatus] = useState("");
  const busy = working !== null;
  const load = useCallback(async () => {
    const response = await fetch(`/api/jobs/${jobId}/variations/pilot-send?extra=${encodeURIComponent(extraId)}`, { cache: "no-store" });
    setView(response.ok ? await response.json() as View : null);
  }, [jobId, extraId]);
  useEffect(() => { void load().catch(() => setView(null)); }, [load, revision]);
  if (!view) return null;

  async function send() {
    if (busy) return;
    setWorking("send"); setStatus("Sending…");
    try {
      const response = await fetch(`/api/jobs/${jobId}/variations/pilot-send`, { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "pilot-extra-send.v1", extraId, revision }) });
      const body = await response.json().catch(() => ({})) as { outcome?: string; to?: string; code?: string };
      if (response.ok) {
        setOpen(false);
        setStatus(body.outcome === "already_sent" ? `Already sent to ${body.to}. Nothing was sent again.`
          : body.outcome === "sent" ? `Sent to ${body.to}.` : `We couldn't confirm the email to ${body.to} left. It won't be sent again by itself.`);
      } else setStatus(failures[body.code ?? ""] ?? "The send couldn't be confirmed. Check below before trying again.");
      await load(); onChanged?.();
    } catch { setStatus("The send couldn't be confirmed. Check below before trying again."); await load().catch(() => undefined); }
    finally { setWorking(null); }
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
  const words = pilotExtraLinkWords(link, revision);
  return <div className="pilot-extra-send" data-testid={`pilot-extra-send-${extraId}`}>
    {view.blocked === "CUSTOMER_EMAIL_REQUIRED" && <p>Add your customer's email in Customer and site to send this extra.</p>}
    {view.blocked === "FIRM_DETAILS_REQUIRED" && <p>Add your firm's email in <a href="/firm-details">Your firm's details</a>, so your customer can reply to you.</p>}
    {words && <p role="note">{words}</p>}
    {sendable && !open && <button type="button" disabled={busy} onClick={() => setOpen(true)}>Send to {view.customer!.name || view.customer!.email}</button>}
    {sendable && open && <div aria-label="What your customer gets">
      <p>To: <strong>{view.customer!.name}</strong> · {view.customer!.email}</p>
      <p>From: {view.extra!.message!.senderName}</p>
      <p>Subject: {view.extra!.message!.subject}</p>
      <pre style={{ whiteSpace: "pre-wrap", font: "inherit" }}>{view.extra!.message!.text.replace(LINK_PLACEHOLDER, "[link to this extra]")}</pre>
      <p>The link opens this extra at {view.extra!.price}. Your customer can read it and agree to it. There is no payment on it.</p>
      <button type="button" disabled={busy} onClick={() => void send()}>{working === "send" ? "Sending…" : "Send now"}</button>
      <button type="button" disabled={busy} onClick={() => setOpen(false)}>Not yet</button>
    </div>}
    {live && <button type="button" disabled={busy} onClick={() => void withdraw(link.linkId)}>Withdraw link</button>}
    <p role="status">{status}</p>
  </div>;
}
