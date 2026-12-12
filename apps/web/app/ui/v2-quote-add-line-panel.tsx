"use client";
import { useEffect, useState } from "react";
import type { QuoteLine } from "@jobguard/core";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { addedLine, addLineAddedText, addLineButton, addLineHeading, addLineHelp, addLineInputLabel,
  addLineProblemText, descriptionAfterAdd, pendingAddLineCommand, settleAddLineCommand, takeStoredAddLineCommands, type AddLineReceipt } from "./v2-quote-add-line";

/** V2-C6: posts one add-line command and returns the new unpriced line, or the reason it was not added. */
export async function postAddLine(jobId: string, description: string, promptId?: string):
  Promise<{ line: QuoteLine; notice: string } | { line: null; notice: string }> {
  return sendAddLine(jobId, pendingAddLineCommand(jobId, description, promptId));
}

async function sendAddLine(jobId: string, command: ReturnType<typeof pendingAddLineCommand>):
  Promise<{ line: QuoteLine; notice: string } | { line: null; notice: string }> {
  try {
    const response = await fetch(`/api/v2-backend/jobs/${encodeURIComponent(jobId)}/quotes/lines`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
    });
    const body = await response.json().catch(() => null) as (AddLineReceipt & { code?: string }) | null;
    if (response.ok && body?.scopeItemId) {
      settleAddLineCommand(command.commandId);
      return { line: addedLine(body), notice: addLineAddedText(body.description) };
    }
    // A refusal the server named is final; anything else may have been saved, so the attempt is kept for a retry.
    if (response.status < 500 && body?.code) settleAddLineCommand(command.commandId);
    return { line: null, notice: addLineProblemText(response.status < 500 ? body?.code : undefined) };
  } catch {
    return { line: null, notice: addLineProblemText(undefined) };
  }
}

/** QE-01: after a reload, each add this tab left unsettled for the job is sent once more with its own command id.
 * The server replays one that was saved (the line shows once) and adds one that never arrived. */
export async function replayUnsettledAddLines(jobId: string) {
  return Promise.all(takeStoredAddLineCommands(jobId).map(command => sendAddLine(jobId, command)));
}

/** The quote editor's "Add a line" box. Shown only where the prompts are, before the quote is sent. */
export function V2QuoteAddLine({ jobId, onAdded }: { jobId: string; onAdded: (line: QuoteLine) => void }) {
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let current = true;
    void replayUnsettledAddLines(jobId).then(results => {
      if (!current) return;
      for (const result of results) if (result.line) onAdded(result.line);
      const last = results.at(-1);
      if (last) setNotice(last.notice);
    });
    return () => { current = false; };
    // Once per job: onAdded changes on every editor render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);
  async function add() {
    const submitted = description;
    if (busy || !submitted.trim()) return;
    setBusy(true);
    const result = await postAddLine(jobId, submitted);
    setBusy(false);
    setNotice(result.notice);
    // The box stays editable while the add is pending: clear it only if the builder has not typed the next line since.
    if (result.line) { onAdded(result.line); setDescription(current => descriptionAfterAdd(current, submitted)); }
  }
  return (
    <section className="quote-add-line" aria-labelledby="quote-add-line-title" data-testid="v2-quote-add-line">
      <h2 id="quote-add-line-title">{addLineHeading}</h2>
      <label>{addLineInputLabel}<input aria-label={addLineInputLabel} maxLength={500} value={description}
        onChange={event => setDescription(event.target.value)}/></label>
      <small style={{ display: "block" }}>{addLineHelp}</small>
      <button type="button" disabled={busy || !description.trim()} onClick={() => void add()}>{addLineButton}</button>
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
