import React from "react";
import type { HandoverContent } from "@jobguard/api/workspace";
import { HandoverPack, type HandoverPhotoRef } from "./v2-handover-label";

/** V2-G3 wording for releasing a handover version and the customer's pack, following M3. Pure: tested with renderToStaticMarkup. */
export const releaseIndependent = "Release is independent of the financial lock.";
export const releaseBlocked = "Press “Finished on site” on the job first";
export const releaseLinkNote = "Practice only: nothing was sent. The local catcher records the delivery but not the link, so this is the only place it is shown; copy it now if you need it.";
export const releaseReplayed = "This version was already released by the earlier attempt, so no new link was made and its link can't be shown again. To give the customer a link you can copy, release it again.";
export const receiptOnly = "Receipt only: acknowledging this pack does not agree the account or sign off any snag.";
export const newerReadOnly = "This version can no longer be acknowledged. Please open the newer link from your builder.";
export const newerAvailable = "Newer version available. Your builder has sent you a link to it. This page still shows the version you were sent.";
export const linkRefused = "This link can’t be opened. It may have expired. Ask your builder for a new one.";
export const linkProblem = "This pack could not open. Nothing was recorded. Try again.";
/** The customer page's opening line. HO-SEND: a real pilot customer is never told it is practice. */
export const packIntro = (pilot: boolean) => pilot ? "For you to keep. It has no prices." : "Practice job: nothing real is sent. No amounts.";
export const photoLoading = "Loading photo…";
export const photoProblem = "This photo could not load. Reload the page to try again.";

const when = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/London" }).format(new Date(iso));

export function releaseLine(row: { version: number; recipient: string; releasedAt: string; acknowledgedAt: string | null; superseded: boolean;
  emailed?: "sent" | "not_confirmed" | "claimed" | null }) {
  // HO-SEND (pilot): whether the one email went. "claimed" (no answer recorded): we can't tell.
  const emailed = row.emailed === "sent" ? ["emailed"] : row.emailed === "claimed" ? ["can’t tell if the email went"] : row.emailed ? ["email not confirmed"] : [];
  return [`Version ${row.version} ${row.emailed ? "sent" : "released"} to ${row.recipient} · ${when(row.releasedAt)}`, ...emailed,
    row.acknowledgedAt ? `acknowledged ${when(row.acknowledgedAt)}` : "acknowledgement pending",
    ...(row.superseded ? ["a newer version was released"] : [])].join(" · ");
}

/** HO-SEND (pilot): the builder's own tap emails the pack link to the job's saved customer, once. */
export const emailPackButton = (version: number) => `Email the pack to your customer · version ${version}`;
export const emailPackConfirm = "Send email";
export const emailPackCancel = "Cancel";
export const emailPackTo = (email: string) => `To: ${email}. They get one email with a link to this version. Replies come to your firm email.`;
export function emailPackResult(outcome: string | undefined, to: string | undefined) {
  if (outcome === "sent") return `Sent to ${to}.`;
  if (outcome === "already_sent") return "Already sent by your earlier tap. Nothing more was sent.";
  if (outcome === "unknown") return "We can’t tell yet if the earlier email went, so nothing more was sent. Try again in 10 minutes, or check with your customer.";
  return "We couldn’t confirm the email went. To try again, send it again: that makes a new link.";
}
export function emailPackProblemText(code: string | undefined) {
  if (code === "CUSTOMER_EMAIL_REQUIRED") return "Not sent: the job has no customer email. Add it on the job’s customer details first.";
  if (code === "FIRM_DETAILS_REQUIRED") return "Not sent: add your firm’s email in Firm details first. Your customer’s replies go there.";
  if (code === "CUSTOMER_LINK_RATE_LIMITED") return "Not sent: too many emails just now. Try again in a few minutes.";
  if (code === "PILOT_SEND_UNAVAILABLE") return "Sending isn’t available right now. Nothing was sent.";
  if (code === "HANDOVER_RECIPIENT_CHANGED") return "Not sent: your customer’s email changed since you checked it. Press the button again to see the new address.";
  return releaseProblemText(code).replace("Not released", "Not sent");
}
export function releaseProblemText(code: string | undefined) {
  if (code === "HANDOVER_SITE_NOT_COMPLETE") return "Not released: press “Finished on site” on the job first.";
  if (code === "HANDOVER_RELEASE_STALE") return "Not released: a newer version has already been released. Reload to see it.";
  if (code === "HANDOVER_NO_RECIPIENT") return "Not released: the job has no customer email. Add it on the job’s parties.";
  return "Not released. Try again.";
}
export const acknowledgedLine = (iso: string) => `Receipt acknowledged ${when(iso)}.`;

/** M3's CustomerPack: the released version exactly as saved, the newer-version note and the receipt-only text. */
export function CustomerPack({ firmName, version, content, newer, photo }: { firmName: string; version: number; content: HandoverContent; newer: boolean;
  photo?: ((ref: HandoverPhotoRef, line: string) => React.ReactNode) | undefined }) {
  return <div className="form">
    {newer && <div role="status" className="note warning"><strong>{newerAvailable}</strong></div>}
    <p>From {firmName} · version {version}</p>
    <HandoverPack content={content} photo={photo}/>
    <p>{receiptOnly}</p>
  </div>;
}
