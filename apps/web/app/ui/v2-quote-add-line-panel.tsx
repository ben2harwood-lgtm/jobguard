"use client";
import { useEffect, useState } from "react";
import type { QuoteLine } from "@jobguard/core";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { addedLine, addLineAddedText, addLineButton, addLineHeading, addLineHelp, addLineInputLabel,
  addLineProblemText, descriptionAfterAdd, pendingAddLineCommand, settleAddLineCommand, takeStoredAddLineCommands, type AddLineCommand, type AddLineReceipt } from "./v2-quote-add-line";

type AddLineResult = { line: QuoteLine; notice: string; unsettled?: undefined } | { line: null; notice: string; unsettled?: AddLineCommand };

/** V2-C6: posts one add-line command and returns the new unpriced line, or the reason it was not added. A typed line
 * (no prompt) is always a new attempt; an outcome that is not known comes back as `unsettled`, to retry by its own id. */
export async function postAddLine(jobId: string, description: string, promptId?: string): Promise<AddLineResult> {
  return sendAddLine(jobId, pendingAddLineCommand(jobId, description, promptId));
}

/** QE-01: sends this exact attempt again, under its own command id. The server replays it if it was saved. */
export async function sendAddLine(jobId: string, command: AddLineCommand): Promise<AddLineResult> {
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
    if (response.status < 500 && body?.code) {
      settleAddLineCommand(command.commandId);
      return { line: null, notice: addLineProblemText(body.code) };
    }
    return { line: null, notice: addLineProblemText(undefined), unsettled: command };
  } catch {
    return { line: null, notice: addLineProblemText(undefined), unsettled: command };
  }
}

/** QE-01: after a reload, each add this tab left unsettled for the job is sent once more with its own command id.
 * The server replays one that was saved (the line shows once) and adds one that never arrived. It runs once per job
 * on this page load: a remounted box gets the same answers, so none is lost to an effect cleanup. */
const replays = new Map<string, Promise<AddLineResult[]>>();
export function replayUnsettledAddLines(jobId: string): Promise<AddLineResult[]> {
  let replay = replays.get(jobId);
  if (!replay) {
    replay = Promise.all(takeStoredAddLineCommands(jobId).map(command => sendAddLine(jobId, command)));
    replays.set(jobId, replay);
  }
  return replay;
}

/** One line per attempt, so a failed line is not hidden behind another line's success. */
function noticeFor(results: readonly AddLineResult[]) {
  return results.map(result => (result.line ? addLineAddedText(result.line.description) : `${result.unsettled ? `${result.unsettled.description}: ` : ""}${result.notice}`)).join(" ");
}

/** The quote editor's "Add a line" box. Shown only where the prompts are, before the quote is sent. `ready` is true
 * once the editor has loaded the saved quote: saved adds are replayed only then, so the loaded quote cannot replace
 * a line the replay brought back. */
export function V2QuoteAddLine({ jobId, ready = true, onAdded }: { jobId: string; ready?: boolean; onAdded: (line: QuoteLine) => void }) {
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState<AddLineCommand[]>([]);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void replayUnsettledAddLines(jobId).then(results => {
      if (!current || !results.length) return;
      for (const result of results) if (result.line) onAdded(result.line);
      setRetry(results.flatMap(result => (result.unsettled ? [result.unsettled] : [])));
      setNotice(noticeFor(results));
    });
    return () => { current = false; };
    // Once per job, after the quote is loaded: onAdded changes on every editor render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, ready]);
  async function add() {
    const submitted = description;
    if (busy || !submitted.trim()) return;
    setBusy(true);
    const result = await postAddLine(jobId, submitted);
    setBusy(false);
    setNotice(result.notice);
    if (result.unsettled) { const command = result.unsettled; setRetry(all => [...all, command]); }
    // The box stays editable while the add is pending: clear it only if the builder has not typed the next line since.
    if (result.line) { onAdded(result.line); setDescription(current => descriptionAfterAdd(current, submitted)); }
  }
  async function retryUnsettled() {
    if (busy || !retry.length) return;
    setBusy(true);
    const results = await Promise.all(retry.map(command => sendAddLine(jobId, command)));
    setBusy(false);
    for (const result of results) if (result.line) onAdded(result.line);
    setRetry(results.flatMap(result => (result.unsettled ? [result.unsettled] : [])));
    setNotice(noticeFor(results));
  }
  return (
    <section className="quote-add-line" aria-labelledby="quote-add-line-title" data-testid="v2-quote-add-line">
      <h2 id="quote-add-line-title">{addLineHeading}</h2>
      <label>{addLineInputLabel}<input aria-label={addLineInputLabel} maxLength={500} value={description}
        onChange={event => setDescription(event.target.value)}/></label>
      <small style={{ display: "block" }}>{addLineHelp}</small>
      <button type="button" disabled={busy || !description.trim()} onClick={() => void add()}>{addLineButton}</button>
      {retry.length > 0 && <button type="button" disabled={busy} onClick={() => void retryUnsettled()}>
        {retry.length === 1 ? `Retry “${retry[0]!.description}”` : `Retry the ${retry.length} lines not confirmed`}</button>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
