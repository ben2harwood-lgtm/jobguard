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
 * on this page load, one answer per attempt: a remounted box gets the same answers, and each line is shown as soon
 * as its own answer arrives, not after the slowest one. */
type ReplayAnswer = { command: AddLineCommand; result: AddLineResult };
const replays = new Map<string, Array<Promise<ReplayAnswer>>>();
export function replayUnsettledAddLines(jobId: string): Array<Promise<ReplayAnswer>> {
  let replay = replays.get(jobId);
  if (!replay) {
    replay = takeStoredAddLineCommands(jobId).map(command => sendAddLine(jobId, command).then(result => ({ command, result })));
    replays.set(jobId, replay);
  }
  return replay;
}

/** The words for one attempt's answer, naming the line when it was not added. */
function noticeFor(command: AddLineCommand, result: AddLineResult) {
  return result.line ? addLineAddedText(result.line.description) : `${command.description}: ${result.notice}`;
}

/** The quote editor's "Add a line" box. Shown only where the prompts are, before the quote is sent. `ready` is true
 * once the editor has read the saved quote successfully: saved adds are replayed only then, so the loaded quote
 * cannot replace a line the replay brought back, and a failed read never leads to a write. */
export function V2QuoteAddLine({ jobId, ready = true, onAdded }: { jobId: string; ready?: boolean; onAdded: (line: QuoteLine) => void }) {
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState<AddLineCommand[]>([]);
  // One answer for one attempt: show its line, and keep or drop that attempt (and only that one) in the Retry list.
  function answered(command: AddLineCommand, result: AddLineResult) {
    if (result.line) onAdded(result.line);
    setRetry(all => [...all.filter(kept => kept.commandId !== command.commandId), ...(result.unsettled ? [result.unsettled] : [])]);
  }
  useEffect(() => {
    if (!ready) return;
    let current = true;
    const notices: string[] = [];
    for (const pending of replayUnsettledAddLines(jobId)) {
      void pending.then(({ command, result }) => {
        if (!current) return;
        answered(command, result);
        notices.push(noticeFor(command, result));
        setNotice(notices.join(" "));
      });
    }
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
    const sent = retry;
    const results = await Promise.all(sent.map(command => sendAddLine(jobId, command)));
    setBusy(false);
    results.forEach((result, index) => {
      answered(sent[index]!, result);
      // A retried line that is now added leaves the box empty if it still holds those words, so it is not added again.
      if (result.line) { const words = sent[index]!.description; setDescription(current => (current.trim() === words ? "" : current)); }
    });
    setNotice(results.map((result, index) => noticeFor(sent[index]!, result)).join(" "));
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
