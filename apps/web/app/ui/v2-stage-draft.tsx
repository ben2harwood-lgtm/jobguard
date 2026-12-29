import React from "react";

// V2-K5B-1: a draft of a deposit or stage invoice. Text only; never an invoice, never numbered or sent.
export type StageDraftView = { draftNo: number; amount: string; extras: string[]; madeAt: string; withdrawnAt: string | null };
export const STAGE_DRAFT_LABEL = "Draft · this is not a VAT invoice · not sent";
export const STAGE_DRAFT_VAT_NOTE = "VAT and the invoice number are added when it is issued. Issuing comes next.";

export function stageDraftLines(stageLabel: string, draft: StageDraftView) {
  return [STAGE_DRAFT_LABEL, `${stageLabel} · draft ${draft.draftNo}`, `£${draft.amount} net`,
    draft.extras.length ? `Includes extras: ${draft.extras.join(", ")}` : "Includes extras: none", STAGE_DRAFT_VAT_NOTE];
}

export const STAGE_DRAFT_UNCHECKED = "We couldn't check whether this draft has been issued, so it can't be withdrawn yet. Press Try again below, or reload the page to check again.";
export function StageDraftCard({ stageLabel, draft, busy, onWithdraw, issued = false, checking = false, unchecked = false }: {
  stageLabel: string; draft: StageDraftView; busy: boolean; onWithdraw: () => void; issued?: boolean;
  /** Outside review: whether the draft is issued isn't known yet, so Withdraw waits (the server refuses it either way). */
  checking?: boolean;
  /** Codex BK4: the read failed, so whether it was issued is unknown: Withdraw stays off, and the card says why. */
  unchecked?: boolean;
}) {
  if (draft.withdrawnAt) return <p data-testid="stage-draft-withdrawn">{`${stageLabel} · draft ${draft.draftNo} withdrawn`}</p>;
  // PILOT-STAGE-ISSUE round 2 walk: once the draft is issued it is an invoice, shown just below; no draft wording, no withdraw.
  if (issued) return <p data-testid="stage-draft-issued">{`${stageLabel} · draft ${draft.draftNo} issued as an invoice`}</p>;
  return <div data-testid="stage-draft" className="card" style={{ minWidth: 0 }}>
    {stageDraftLines(stageLabel, draft).map(line => <p key={line}>{line}</p>)}
    <button type="button" disabled={busy || checking || unchecked} onClick={onWithdraw}>Withdraw draft</button>
    {checking && <p role="status">Checking whether this draft has been issued…</p>}
    {unchecked && <p role="alert" data-testid="stage-draft-unchecked">{STAGE_DRAFT_UNCHECKED}</p>}
  </div>;
}
