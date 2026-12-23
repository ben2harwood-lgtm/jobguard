import * as React from "react";
import { CustomerFrame, Heading, Records, customerStyles as styles } from "../customer-frame/frame";

export type ShownStage = { snapshot: { completionId: string; stage: string; scopeItemId: string; completedAt: string; evidenceLinkId: string;
  evidenceId: string; evidenceType: string; evidenceHash: string; objectVersionId: string; statement: string };
  hash: string; reviewRequired: boolean; acknowledgement: { id: string } | null };

export const stageName = (stage: string) => { const words = stage.replace(/[_-]+/gu, " ").trim(); return words.charAt(0).toUpperCase() + words.slice(1); };
const day = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? iso
  : date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" }); };

/** Design brief 16, stages. The recorded statement is what the customer presses on, so it stays word for word. */
export function DesignedStages({ stages, message, busy, acknowledge, practice }:
  { practice?: boolean; stages: ShownStage[]; message: string; busy: boolean; acknowledge: (stage: ShownStage) => void }) {
  const waiting = stages.filter(stage => !stage.reviewRequired && !stage.acknowledgement).length;
  const heading = !stages.length ? "Finished stages" : waiting === 0 ? "Nothing to look at." : waiting === 1 ? "One finished stage to look at." : `${waiting} finished stages to look at.`;
  return <CustomerFrame practice={practice}>
    <Heading>{heading}</Heading>
    <p role="status" className={styles.sub}>{stages.length ? "" : message}</p>
    {stages.map(stage => <article key={stage.snapshot.completionId} className={styles.card}>
      <h2 className={styles.title}>{stageName(stage.snapshot.stage)}{stage.reviewRequired ? "" : " is finished."}</h2>
      <p className={styles.quiet}>{day(stage.snapshot.completedAt)}</p>
      {stage.acknowledgement && <p>You’ve said you’ve seen this.</p>}
      {stage.reviewRequired ? <p>Your builder needs to check this one again.</p>
        : !stage.acknowledgement && <><p>{stage.snapshot.statement}</p>
          <button type="button" className={styles.press} disabled={busy} onClick={() => acknowledge(stage)}>I’ve seen this</button></>}
    </article>)}
    <Records rows={stages.flatMap(stage => [[`${stageName(stage.snapshot.stage)}, ${day(stage.snapshot.completedAt)}`,
      <>Completion {stage.snapshot.completionId}<br/>Work item {stage.snapshot.scopeItemId}<br/>Recorded {stage.snapshot.completedAt}<br/>
        Evidence link {stage.snapshot.evidenceLinkId}<br/>Evidence {stage.snapshot.evidenceId}, {stage.snapshot.evidenceType}<br/>
        Evidence fingerprint {stage.snapshot.evidenceHash}<br/>File version {stage.snapshot.objectVersionId}<br/>Snapshot fingerprint {stage.hash}</>] as const])}/>
    <a className={styles.link} href="/customer/sign-in">‹ Your job</a>
  </CustomerFrame>;
}
