import * as React from "react";
import type { HandoverLinkView } from "@jobguard/api/workspace";
import { Alert, CustomerFrame, Heading, Records, customerStyles as styles } from "../../customer-frame/frame";
import { linkProblem, newerAvailable, newerReadOnly } from "../../ui/v2-handover-release-label";

type Section = HandoverLinkView["content"]["sections"][number];
/** A row's second line, only where it can be said in a homeowner's words. */
export function sectionLine(section: Section) {
  if (section.key === "contacts") return "Who to call";
  if (section.key !== "certificates") return null;
  const coming = section.lines.filter(line => line.startsWith("Still needed: ")).length, here = section.lines.length - coming;
  return [here ? `${here} here` : null, coming ? `${coming} still to come` : null].filter(Boolean).join(", ");
}
export const receiptLine = "This says you received it. It doesn’t agree any money or say you’re happy with every part of the work.";

const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "Europe/London" }).format(new Date(iso));
const dayAndTime = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  timeZone: "Europe/London" }).format(new Date(iso));

/** Design brief 16, handover. The pack is the released version exactly as saved; only the frame around it changes. */
export function DesignedPack({ view, failure, refused, acknowledgedAt, error, busy, acknowledge, practice }: {
  practice?: boolean;
  view: HandoverLinkView | null; failure: "refused" | "problem" | null; refused: boolean; acknowledgedAt: string | null;
  error: "refused" | "problem" | null; busy: boolean; acknowledge: () => void;
}) {
  if (refused) return <CustomerFrame practice={practice} testId="handover-pack-page">
    <Heading>This link has stopped working.</Heading><Alert>Ask your builder for a new one.</Alert>
  </CustomerFrame>;
  if (failure === "problem" || !view) return <CustomerFrame practice={practice} testId="handover-pack-page">
    <Heading>Your handover pack</Heading><Alert>{linkProblem}</Alert>
  </CustomerFrame>;
  return <CustomerFrame practice={practice} firm={view.firmName} testId="handover-pack-page">
    <Heading sub={`Sent ${day(view.releasedAt)}`}>Your handover pack</Heading>
    {view.newerAvailable && <Alert role="status">{newerAvailable}</Alert>}
    <div className={`${styles.card} ${styles.rows}`}>
      {view.content.sections.map(section => <details key={section.key} className={styles.row}>
        <summary><span><strong>{section.title}</strong>{sectionLine(section) && <small>{sectionLine(section)}</small>}</span></summary>
        <div className={styles.rowBody}>{section.lines.map((line, index) => <p key={index}>{line}</p>)}</div>
      </details>)}
    </div>
    {acknowledgedAt ? <p role="status" className={styles.card}>You told {view.firmName} you’ve got your pack, {dayAndTime(acknowledgedAt)}.</p>
      : view.newerAvailable ? <p role="status" className={styles.card}>{newerReadOnly}</p>
      : <><button type="button" className={styles.press} disabled={busy} onClick={acknowledge}>I’ve got my pack</button>
        <p className={styles.under}>{receiptLine}</p></>}
    {error === "problem" && <Alert>{linkProblem}</Alert>}
    <Records rows={[["Pack version", view.version], ["Sent", dayAndTime(view.releasedAt)]]}/>
  </CustomerFrame>;
}
