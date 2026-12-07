"use client";
import React, { useEffect, useRef, useState } from "react";
import { parsePoundsToPence } from "@jobguard/core";
import type { DayworkSheetView } from "@jobguard/api/workspace";
import { jobPageFetch as fetch } from "./job-page-fetch";

// V2-F7: one day's hours and materials. Saving makes the next version of the sheet's own extra; the customer
// approves that exact version from their link. The builder can't approve a sheet here.
type Labour = { who: string; hours: string; rate: string };
type Material = { description: string; quantity: string; unit: string; price: string };
type Draft = { workDate: string; labour: Labour[]; materials: Material[]; note: string };
const today = () => new Date().toISOString().slice(0, 10);
const blank = (): Draft => ({ workDate: today(), labour: [{ who: "", hours: "", rate: "" }], materials: [], note: "" });
const control = { minHeight: 44, maxWidth: "100%" };
export const dayworkPounds = (pence: number) => `£${(Math.trunc(pence / 100)).toLocaleString("en-GB")}.${String(pence % 100).padStart(2, "0")}`;
const asPounds = (pence: number) => `${Math.trunc(pence / 100)}.${String(pence % 100).padStart(2, "0")}`;
const stateLabel: Record<DayworkSheetView["state"], string> = {
  waiting_for_customer: "Waiting for the customer to approve it by link",
  approved_by_customer: "Approved by the customer",
  rejected: "Turned down",
};

/** The command body for a draft, or a message saying what to fix. Prices are typed in pounds. */
export function dayworkSheetFromDraft(draft: Draft): { sheet: object } | { problem: string } {
  try {
    const labour = draft.labour.filter(line => line.who || line.hours || line.rate)
      .map(line => ({ who: line.who.trim(), hours: line.hours.trim(), ratePence: parsePoundsToPence(line.rate.trim()) }));
    const materials = draft.materials.filter(line => line.description || line.quantity || line.unit || line.price)
      .map(line => ({ description: line.description.trim(), quantity: line.quantity.trim(), unit: line.unit.trim(),
        unitPricePence: parsePoundsToPence(line.price.trim()) }));
    if (!labour.length && !materials.length) return { problem: "Add at least one line of hours or materials." };
    return { sheet: { workDate: draft.workDate, labour, materials, ...(draft.note.trim() ? { note: draft.note.trim() } : {}) } };
  } catch {
    return { problem: "Enter prices in pounds, like 32.50." };
  }
}

/** Everything that changes the draft is locked while it saves, so no edit is lost when the saved form clears. */
export function DraftLock({ busy, children }: { busy: boolean; children: React.ReactNode }) {
  return <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>{children}</fieldset>;
}

export function V2Daywork({ jobId }: { jobId: string }) {
  const [sheets, setSheets] = useState<DayworkSheetView[]>([]), [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [draft, setDraft] = useState<Draft>(blank), [editing, setEditing] = useState<DayworkSheetView | null>(null);
  const pending = useRef<{ key: string; commandId: string } | null>(null);
  const url = `/api/jobs/${encodeURIComponent(jobId)}/daywork`;
  async function load() {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load daywork sheets");
    setSheets((await response.json()).sheets); setLoaded(true);
  }
  useEffect(() => { void load().catch(cause => setError(cause.message)); }, [jobId]); // request-scoped endpoint
  async function save() {
    const built = dayworkSheetFromDraft(draft);
    if ("problem" in built) throw new Error(built.problem);
    const target = editing ? { action: "revise", sheetId: editing.id, expectedVersion: editing.current.version } : { action: "create" };
    const key = JSON.stringify({ ...target, sheet: built.sheet });
    // The same command id for an exact retry after an unknown outcome.
    if (pending.current?.key !== key) pending.current = { key, commandId: crypto.randomUUID() };
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "v2-daywork-command.v1", commandId: pending.current.commandId, ...target, sheet: built.sheet }) });
    if (!response.ok) {
      const { code } = await response.json();
      if (code === "DAYWORK_VERSION_CONFLICT" || code === "DAYWORK_CLOSED") {
        await load(); pending.current = null;
        throw new Error(code === "DAYWORK_CLOSED" ? "The customer has already answered this sheet, so it can't change."
          : "This sheet changed. Check it again before saving.");
      }
      throw new Error(code === "DAYWORK_JOB_NOT_LIVE" ? "Daywork can be recorded once the job is live." : "Could not save the daywork sheet. Check the lines and try again.");
    }
    await load(); pending.current = null; setEditing(null); setDraft(blank());
  }
  function edit(sheet: DayworkSheetView) {
    setEditing(sheet);
    setDraft({ workDate: sheet.workDate, note: sheet.current.note ?? "",
      labour: sheet.current.labour.map(line => ({ who: line.who, hours: line.hours, rate: asPounds(line.ratePence) })),
      materials: sheet.current.materials.map(line => ({ description: line.description, quantity: line.quantity, unit: line.unit,
        price: asPounds(line.unitPricePence) })) });
  }
  const setLabour = (index: number, change: Partial<Labour>) =>
    setDraft({ ...draft, labour: draft.labour.map((line, at) => at === index ? { ...line, ...change } : line) });
  const setMaterial = (index: number, change: Partial<Material>) =>
    setDraft({ ...draft, materials: draft.materials.map((line, at) => at === index ? { ...line, ...change } : line) });
  return <section data-testid="v2-daywork" aria-label="Daywork sheets" className="materials-panel" aria-busy={busy} style={{ overflowWrap: "anywhere" }}>
    <h2>Daywork sheets</h2>
    <p>Practice sandbox — synthetic data; nothing is sent or charged. Hours and materials for one day become an extra the customer approves by link.</p>
    {error && <p role="alert" tabIndex={-1} ref={element => { element?.focus(); }}>{error}</p>}
    {loaded && !sheets.length && <p>No daywork sheets yet.</p>}
    {sheets.map(sheet => <article key={sheet.id} aria-label={`Daywork ${sheet.workDate}`}>
      <h3>Daywork {sheet.workDate} · version {sheet.current.version}</h3>
      <ul>
        {sheet.current.labour.map((line, at) => <li key={`l${at}`}>{line.who}: {line.hours} h at {dayworkPounds(line.ratePence)} = {dayworkPounds(line.pence)}</li>)}
        {sheet.current.materials.map((line, at) => <li key={`m${at}`}>{line.description}: {line.quantity} {line.unit} at {dayworkPounds(line.unitPricePence)} = {dayworkPounds(line.pence)}</li>)}
      </ul>
      <p data-testid="daywork-total">Labour {dayworkPounds(sheet.current.labourPence)} · Materials {dayworkPounds(sheet.current.materialsPence)} · Total {dayworkPounds(sheet.current.totalPence)}</p>
      <p role="status">{stateLabel[sheet.state]}{sheet.approvedVersion ? ` (version ${sheet.approvedVersion})` : ""}</p>
      {sheet.state === "waiting_for_customer" && <button style={control} disabled={busy} onClick={() => edit(sheet)}>Change this sheet</button>}
    </article>)}
    <form onSubmit={event => { event.preventDefault(); void (async () => {
      setBusy(true); setError("");
      try { await save(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save the daywork sheet"); }
      finally { setBusy(false); }
    })(); }}>
      <h3>{editing ? `Change daywork ${editing.workDate}` : "Record a day's work"}</h3>
      <DraftLock busy={busy}>
      <label>Day<input style={control} type="date" required disabled={Boolean(editing)} value={draft.workDate}
        onChange={event => setDraft({ ...draft, workDate: event.target.value })}/></label>
      <fieldset><legend>Hours</legend>
        {draft.labour.map((line, at) => <div key={at}>
          <label>Who<input style={control} maxLength={80} value={line.who} onChange={event => setLabour(at, { who: event.target.value })}/></label>
          <label>Hours<input style={control} inputMode="decimal" placeholder="7.5" value={line.hours} onChange={event => setLabour(at, { hours: event.target.value })}/></label>
          <label>Rate per hour (£)<input style={control} inputMode="decimal" placeholder="32.50" value={line.rate} onChange={event => setLabour(at, { rate: event.target.value })}/></label>
        </div>)}
        <button style={control} type="button" onClick={() => setDraft({ ...draft, labour: [...draft.labour, { who: "", hours: "", rate: "" }] })}>Add hours</button>
      </fieldset>
      <fieldset><legend>Materials</legend>
        {draft.materials.map((line, at) => <div key={at}>
          <label>Material<input style={control} maxLength={200} value={line.description} onChange={event => setMaterial(at, { description: event.target.value })}/></label>
          <label>Quantity<input style={control} inputMode="decimal" value={line.quantity} onChange={event => setMaterial(at, { quantity: event.target.value })}/></label>
          <label>Unit<input style={control} maxLength={20} placeholder="each" value={line.unit} onChange={event => setMaterial(at, { unit: event.target.value })}/></label>
          <label>Price each (£)<input style={control} inputMode="decimal" placeholder="12.34" value={line.price} onChange={event => setMaterial(at, { price: event.target.value })}/></label>
        </div>)}
        <button style={control} type="button" onClick={() => setDraft({ ...draft, materials: [...draft.materials, { description: "", quantity: "", unit: "", price: "" }] })}>Add material</button>
      </fieldset>
      <label>Note (optional)<input style={control} maxLength={500} value={draft.note} onChange={event => setDraft({ ...draft, note: event.target.value })}/></label>
      <button style={control} className="primary" disabled={busy || !loaded} type="submit">{editing ? "Save new version for the customer" : "Save daywork sheet"}</button>
      {editing && <button style={control} type="button" onClick={() => { setEditing(null); setDraft(blank()); }}>Cancel</button>}
      </DraftLock>
    </form>
  </section>;
}
