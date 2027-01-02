"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DataKeepingStatus } from "@jobguard/api/workspace";
// Q144 review P2-4: a successful erase publishes the page's job-saved event, so the extras panel drops its said words.
import { jobPageFetch as fetch } from "./job-page-fetch";

const longDate = (date: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
  .format(new Date(`${date}T00:00:00Z`));

/** The plain sentence about how long this job is kept. */
export function keepingSentence(status: Pick<DataKeepingStatus, "contractForm" | "endedOn" | "keepUntil">) {
  const years = status.contractForm === "deed" ? "12 years (the contract was signed as a deed)" : "6 years";
  if (!status.endedOn || !status.keepUntil) return `This job's records and saved spoken words are kept for ${years} after the job ends.`;
  // The end date is the latest work record once the job is finished on site or closed, so it is named as that.
  return `This job's work is finished, with its last work record dated ${longDate(status.endedOn)}. Its records and saved spoken words are kept until ${longDate(status.keepUntil)}, ${years} after that date.`;
}

// V2-DF-12: how long this job is kept, the builder's deed answer, the job's export, and erasing the saved
// spoken words once the keep period is over. Nothing is sent from here.
export function V2DataKeeping({ jobId }: { jobId: string }) {
  const [status, setStatus] = useState<DataKeepingStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  const path = `/api/jobs/${jobId}/data-keeping`;

  const load = useCallback(async () => {
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error("load");
      setStatus(await response.json() as DataKeepingStatus);
    } catch { setError("How long this job is kept is unavailable. Reload to try again."); }
  }, [path]);
  useEffect(() => { void load(); }, [load]);

  async function send(key: string, body: (commandId: string) => Record<string, unknown>, failure: string) {
    // The same press retried keeps its command id, so it has one effect.
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-data-keeping-command.v1", ...body(pending.current.commandId) }) });
      const result = await response.json() as { code?: string };
      if (response.ok) { pending.current = null; setConfirming(false); }
      else setError(result.code === "KEEPING_PERIOD_NOT_OVER" ? "The keep period isn't over yet, so the saved words stay."
        : result.code === "KEEPING_NOTHING_TO_ERASE" ? "There are no saved words left to erase."
        : result.code === "KEEPING_DEED_LOCKED" ? "The job has ended, so a deed can't be changed to a shorter keep period." : failure);
      await load();
    } catch { setError(failure); }
    finally { setBusy(false); }
  }

  const words = status?.savedWords;
  const left = words ? words.sources - words.erased : 0;
  return <section aria-labelledby="data-keeping-heading" className="card" data-testid="v2-data-keeping">
    <h2 id="data-keeping-heading">Keeping this job's records</h2>
    {error && <p role="alert">{error}</p>}
    {status === null ? <p>Loading…</p> : <>
      <p>{keepingSentence(status)}</p>
      <fieldset>
        <legend>Was the contract signed as a deed?</legend>
        <label><input type="radio" name={`deed-${jobId}`} disabled={busy || (status.endedOn !== null && status.contractForm === "deed")}
          checked={status.contractFormChosen && status.contractForm === "simple"}
          onChange={() => void send("form:simple", commandId => ({ action: "set_contract_form", commandId, contractForm: "simple" }),
            "Could not save your answer. Try again.")}/> No, an ordinary contract (kept 6 years)</label>
        <label><input type="radio" name={`deed-${jobId}`} disabled={busy} checked={status.contractFormChosen && status.contractForm === "deed"}
          onChange={() => void send("form:deed", commandId => ({ action: "set_contract_form", commandId, contractForm: "deed" }),
            "Could not save your answer. Try again.")}/> Yes, signed as a deed (kept 12 years)</label>
        {!status.contractFormChosen && <p>Not answered yet, so the job is kept for 6 years.</p>}
      </fieldset>
      <p><a href={`/api/jobs/${jobId}/data-export`} download>Download everything held about this job</a></p>
      <a href={`/api/jobs/${jobId}/data-export?format=summary`} download
        className="btn primary" style={{ minHeight: 48 }}>Download a job summary to print</a>
      {words && words.sources > 0 && (left === 0
        ? <p>The notes the quote was made from (spoken or typed) and the words said for extras were erased{words.erasedAt ? ` on ${longDate(words.erasedAt.slice(0, 10))}` : ""}, with the Final Check copy and the quote review's quoted excerpts. The quote, its lines and questions, walk notes, diary entries and the job's other records stay until they are deleted with the job, and they can still hold short pieces of the words.</p>
        : status.periodOver
          ? (confirming
            ? <p>Erase the notes this job's quote was made from (spoken or typed) and the words said for extras for good, with their Final Check copy and the quote review's quoted excerpts? This can't be undone. Quote lines and extra descriptions you kept, walk notes, diary entries and the job's other records stay until they are deleted with the job, and they may repeat some of the same words. <button type="button" disabled={busy}
                onClick={() => void send("erase", commandId => ({ action: "erase_saved_words", commandId }),
                  "Could not erase the quote notes. Try again.")}>Erase them</button> <button type="button" disabled={busy}
                onClick={() => setConfirming(false)}>Keep them</button></p>
            : <p>The keep period is over. <button type="button" disabled={busy} onClick={() => setConfirming(true)}>Erase the notes the quote was made from</button></p>)
          : <p>The notes the quote was made from can be erased once the keep period is over.</p>)}
      <details>
        <summary>What Complete Works keeps, and who else handles it</summary>
        <ul>{status.schedule.map(rule => <li key={rule.kind}><strong>{rule.label}:</strong> {rule.covers} Kept: {rule.keep}</li>)}</ul>
        <p>Other companies that handle job data:</p>
        <ul>{status.subProcessors.map(item => <li key={item.name}><strong>{item.name}</strong> ({item.inUse ? "in use" : "only if switched on"}): {item.does} {item.data}</li>)}</ul>
      </details>
    </>}
  </section>;
}
