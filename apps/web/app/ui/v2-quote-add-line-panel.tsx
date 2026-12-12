"use client";
import { useEffect, useState } from "react";
import type { QuoteLine } from "@jobguard/core";
import { jobPageFetch as fetch } from "./job-page-fetch";
import { addedLine, addLineAddedText, addLineButton, addLineHeading, addLineHelp, addLineInputLabel,
  addLineProblemText, descriptionAfterAdd, pendingAddLineCommand, settleAddLineCommand, unsettledAddLineCommands, ADD_LINE_SETTLED_EVENT, announceAddLineChange, addLineUnsettledText, type AddLineCommand, type AddLineReceipt } from "./v2-quote-add-line";

const ADD_LINE_FINAL_REFUSALS = ["QUOTE_NOT_EDITABLE", "QUOTE_ADD_LINE_INVALID", "QUOTE_COMMAND_CONFLICT"];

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
    // Only a refusal of this command itself is final. Sign-in, access and not-found refusals are answered before the
    // command is looked at, so they say nothing about an earlier send: that attempt is kept for a retry, as is anything else.
    if (body?.code && ADD_LINE_FINAL_REFUSALS.includes(body.code)) {
      settleAddLineCommand(command.commandId);
      return { line: null, notice: addLineProblemText(body.code) };
    }
    announceAddLineChange();
    return { line: null, notice: addLineProblemText(undefined), unsettled: command };
  } catch {
    announceAddLineChange();
    return { line: null, notice: addLineProblemText(undefined), unsettled: command };
  }
}

/** The quote editor's "Add a line" box. Shown only where the prompts are, before the quote is sent. `ready` is true
 * once the editor has read the saved quote successfully. QE-01: nothing is resent on its own. Once the quote has
 * loaded, each unsettled add for this job is listed with its own Retry button, which resends it under its own command
 * id (the server replays it if it was saved, so it never adds a second line). */
export function V2QuoteAddLine({ jobId, ready = true, onAdded }: { jobId: string; ready?: boolean; onAdded: (line: QuoteLine) => void }) {
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [unsettled, setUnsettled] = useState<AddLineCommand[]>([]);
  const [retrying, setRetrying] = useState<string[]>([]);
  useEffect(() => {
    if (!ready) return;
    const refresh = () => setUnsettled(unsettledAddLineCommands(jobId));
    refresh();
    window.addEventListener(ADD_LINE_SETTLED_EVENT, refresh);
    return () => window.removeEventListener(ADD_LINE_SETTLED_EVENT, refresh);
  }, [jobId, ready]);
  async function add() {
    const submitted = description;
    if (busy || !ready || !submitted.trim()) return;
    setBusy(true);
    const result = await postAddLine(jobId, submitted);
    setBusy(false);
    setNotice(result.notice);
    setUnsettled(unsettledAddLineCommands(jobId));
    // The box stays editable while the add is pending: clear it only if the builder has not typed the next line since.
    // An add whose outcome is unknown is cleared too: it is now in the Retry list, and pressing Add on the same text
    // would send a new attempt and could add the line twice.
    if (result.line) onAdded(result.line);
    if (result.line || result.unsettled) setDescription(current => descriptionAfterAdd(current, submitted));
  }
  // One line, one Retry: each answer is applied as soon as it arrives.
  async function retry(command: AddLineCommand) {
    if (retrying.includes(command.commandId)) return;
    setRetrying(all => [...all, command.commandId]);
    const result = await sendAddLine(jobId, command);
    setRetrying(all => all.filter(id => id !== command.commandId));
    if (result.line) onAdded(result.line);
    setNotice(result.line ? result.notice : `${command.description}: ${result.notice}`);
    setUnsettled(unsettledAddLineCommands(jobId));
  }
  return (
    <section className="quote-add-line" aria-labelledby="quote-add-line-title" data-testid="v2-quote-add-line">
      <h2 id="quote-add-line-title">{addLineHeading}</h2>
      <label>{addLineInputLabel}<input aria-label={addLineInputLabel} maxLength={500} value={description}
        onChange={event => setDescription(event.target.value)}/></label>
      <small style={{ display: "block" }}>{addLineHelp}</small>
      <button type="button" disabled={busy || !ready || !description.trim()} onClick={() => void add()}>{addLineButton}</button>
      {ready && unsettled.length > 0 && <div role="status" data-testid="add-line-unsettled">
        <p>{addLineUnsettledText}</p>
        {unsettled.map(command => <button type="button" key={command.commandId} disabled={retrying.includes(command.commandId)}
          onClick={() => void retry(command)}>Retry “{command.description}”</button>)}
      </div>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
