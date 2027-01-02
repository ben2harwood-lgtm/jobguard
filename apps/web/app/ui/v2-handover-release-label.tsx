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
export const photoLoading = "Loading photo…";
export const photoProblem = "This photo could not load. Reload the page to try again.";

const when = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/London" }).format(new Date(iso));

export const earlierContact = "Sent to an earlier customer contact · this link no longer opens";
export const releaseToCurrent = "Release to the current customer";
export const stopLink = "Stop this link";
export const stopReasonLabel = "Why are you stopping it? (only you see this)";

type ReleaseRow = { version: number; recipient: string; releasedAt: string; acknowledgedAt: string | null; superseded: boolean;
  stoppedAt: string | null; recipientCurrent: boolean };
export function releaseLine(row: ReleaseRow) {
  return [`Version ${row.version} released to ${row.recipient} · ${when(row.releasedAt)}`,
    row.acknowledgedAt ? `acknowledged ${when(row.acknowledgedAt)}` : "acknowledgement pending",
    ...(row.superseded ? ["a newer version was released"] : []),
    ...(row.stoppedAt ? [`link stopped ${when(row.stoppedAt)}`] : []),
    ...(!row.stoppedAt && !row.recipientCurrent ? [earlierContact] : [])].join(" · ");
}
/** V2-G4: a link the builder may still stop. An expired one already refuses, so it offers nothing. */
export const linkStoppable = (row: ReleaseRow & { expiresAt: string }, now = Date.now()) =>
  !row.stoppedAt && row.recipientCurrent && Date.parse(row.expiresAt) > now;
export function stopProblemText(code: string | undefined) {
  if (code === "HANDOVER_LINK_ALREADY_STOPPED") return "This link was already stopped.";
  if (code === "HANDOVER_RELEASE_INVALID_COMMAND") return "Not stopped: add a reason of up to 200 characters.";
  return "Not stopped. Try again.";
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
