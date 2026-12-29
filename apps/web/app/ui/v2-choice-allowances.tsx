"use client";
import React, { useEffect, useRef, useState } from "react";
import type { ChoiceAllowanceView } from "@jobguard/api/workspace";

/** `baseVersion` is the allowance version this form was filled from; a save sends it, so a stale form is refused. */
export type Form = { baseVersion: number; basis: "per_unit" | "total"; amount: string; quantity: string; unit: string; decideBy: string; item: string; chosen: string };
const formFor = (choice: ChoiceAllowanceView): Form => ({
  baseVersion: choice.latestVersion, basis: choice.allowance?.basis ?? "per_unit", amount: choice.allowance?.amount ?? "",
  quantity: choice.allowance?.basis === "per_unit" ? choice.allowance.quantity : "", unit: choice.allowance?.basis === "per_unit" ? choice.allowance.unit : "",
  decideBy: choice.allowance?.decideBy ?? choice.neededBy, item: choice.chosen?.item ?? "", chosen: choice.chosen?.amount ?? "",
});
/** Forms after a load or save: the saved choice (or all, on load) shows what was stored; the rest keep unsaved edits. */
export const mergeForms = (current: Record<string, Form>, next: ChoiceAllowanceView[], saved?: string): Record<string, Form> =>
  Object.fromEntries(next.map(choice => [choice.factId,
    saved === undefined || choice.factId === saved || !current[choice.factId] ? formFor(choice) : current[choice.factId]!]));
const per = (choice: ChoiceAllowanceView) => choice.allowance?.basis === "per_unit" ? ` per ${choice.allowance.unit}` : "";
const draftWords: Record<NonNullable<ChoiceAllowanceView["draft"]>["state"], string> = {
  being_drafted: "Making a draft extra…", awaiting_approval: "Draft extra for you to check in Extras",
  approved: "Extra approved", rejected: "Draft extra rejected",
};

export function V2ChoiceAllowances({ jobId }: { jobId: string }) {
  const [choices, setChoices] = useState<ChoiceAllowanceView[] | null>(null);
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // While an interrupted change is being finished, forms are locked: the resume response resets every form.
  const [recovering, setRecovering] = useState(false);
  const pending = useRef<{ fingerprint: string; commandId: string } | null>(null);
  const path = `/api/jobs/${jobId}/choice-allowances`;
  // Resets the saved choice's form (or every form on first load); other forms keep any unsaved edits.
  const show = (next: ChoiceAllowanceView[], saved?: string) => {
    setChoices(next);
    setForms(current => mergeForms(current, next, saved));
  };
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const response = await fetch(path, { cache: "no-store" });
        const data = await response.json();
        if (!active) return;
        if (!response.ok) { setError("We could not load the choices. Try again."); return; }
        show(data); setError("");
        // Loading changes nothing; an interrupted change is finished by one origin-checked request.
        if (!(data as ChoiceAllowanceView[]).some(choice => choice.unfinished === "UNFINISHED")) return;
        setRecovering(true);
        try {
          const resumed = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ version: "v2-choice-allowance-resume.v1" }) });
          if (active && resumed.ok) show(await resumed.json());
        } finally { if (active) setRecovering(false); }
      } catch { if (active) setError("We could not load the choices. Try again."); }
    })();
    return () => { active = false; };
  }, [path]);
  const change = (factId: string, patch: Partial<Form>) => setForms(current => ({ ...current, [factId]: { ...current[factId]!, ...patch } }));
  const save = async (choice: ChoiceAllowanceView) => {
    const form = forms[choice.factId]!;
    const body = { version: "v2-choice-allowance-command.v1", factId: choice.factId, expectedVersion: form.baseVersion,
      allowance: form.basis === "per_unit" ? { basis: "per_unit", amount: form.amount, quantity: form.quantity, unit: form.unit }
        : { basis: "total", amount: form.amount },
      decideBy: form.decideBy, chosen: form.item.trim() ? { item: form.item, amount: form.chosen } : null };
    const fingerprint = JSON.stringify(body);
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, commandId: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, commandId: pending.current.commandId }) });
      const data = await response.json();
      if (!response.ok) {
        setError(data.code === "CHOICE_ALLOWANCE_VERSION_CONFLICT" ? "This choice has changed. Reload the page and check it."
          : data.code === "CHOICE_ALLOWANCE_JOB_CLOSED" ? "You can only add or remove extras while the job is live. Check the job in Extras."
          : data.code === "CHOICE_ALLOWANCE_DRAFT_REFUSED" ? "We could not make a draft extra. Check the job is live and try again."
          : "We could not save this choice. Check the date and prices. Use pounds and pence, like 25.50.");
        return;
      }
      pending.current = null;
      show(data.choices, choice.factId);
    } catch { setError("We could not check if this saved. Reload the page before trying again."); }
    finally { setBusy(false); }
  };
  return <section aria-labelledby="choice-allowances-heading" className="card card-body" style={{ overflowWrap: "anywhere" }} data-testid="v2-choice-allowances">
    <h2 id="choice-allowances-heading">Customer choices and allowances</h2>
    <p>Practice only. Use made-up details. We send nothing and charge nothing.</p>
    <p>The allowance is what you set aside. If the choice costs more, we make one draft extra for the difference. Check it in Extras. The price only goes up if you approve it. Prices do not include VAT.</p>
    {error && <p role="alert">{error}</p>}
    {!choices && !error && <p>Loading customer choices…</p>}
    {choices?.length === 0 && <p>No choices yet. Add a customer question from your spoken quote on the Work page.</p>}
    {choices && choices.length > 0 && <ul style={{ listStyle: "none", padding: 0 }}>{choices.map(choice => {
      const form = forms[choice.factId]!;
      return <li key={choice.factId} style={{ minWidth: 0, marginBottom: 24 }}>
        <h3>{choice.question}</h3>
        {choice.late === "overdue" && <p role="status"><strong>Late.</strong> No choice by {choice.allowance?.decideBy}.</p>}
        {choice.late === "chosen_late" && <p role="status"><strong>Late.</strong> Chosen after {choice.allowance?.decideBy}.</p>}
        {choice.allowance ? <p>Allowance £{choice.allowance.amount}{per(choice)}{choice.allowance.basis === "per_unit" ? ` for ${choice.allowance.quantity} ${choice.allowance.unit}` : " in total"} · decide by {choice.allowance.decideBy}</p>
          : <p>No allowance set.</p>}
        {choice.chosen && <p>The customer chose {choice.chosen.item} at £{choice.chosen.amount}{per(choice)}</p>}
        {choice.draft && <p>{draftWords[choice.draft.state]}{choice.draft.amount ? `: £${choice.draft.amount}` : ""}</p>}
        {choice.allowance && choice.chosen && !choice.draft && !choice.warning && <p>This fits the allowance. No extra needed.</p>}
        {choice.withdrawn.filter(entry => entry.outcome === "withdrawn").length > 0 && <p>The choice changed, so we took back the old draft extra.</p>}
        {choice.warning && <p role="alert">{choice.warning}</p>}
        {choice.unfinished === "JOB_CLOSED" ? <p role="alert">The job closed before we could finish this change. Check Extras for any draft left there.</p>
          : choice.unfinished && <p role="alert">Reload the page to finish saving this choice.</p>}
        <form onSubmit={event => { event.preventDefault(); void save(choice); }}>
          <fieldset className="form" disabled={busy || recovering} style={{ minWidth: 0, margin: 0 }}><legend>Allowance and choice</legend>
            <label>How is the allowance set? <select value={form.basis} onChange={event => change(choice.factId, { basis: event.target.value as Form["basis"] })}>
              <option value="per_unit">Per unit</option><option value="total">Total</option></select></label>
            <label>Allowance (£{form.basis === "per_unit" ? " per unit" : ""}) <input required inputMode="decimal" value={form.amount}
              onChange={event => change(choice.factId, { amount: event.target.value })}/></label>
            {form.basis === "per_unit" && <>
              <label>How many? <input required inputMode="decimal" value={form.quantity} onChange={event => change(choice.factId, { quantity: event.target.value })}/></label>
              <label>Unit, like m² or boxes <input required maxLength={40} value={form.unit} onChange={event => change(choice.factId, { unit: event.target.value })}/></label>
            </>}
            <label>Decide by <input required type="date" value={form.decideBy} onChange={event => change(choice.factId, { decideBy: event.target.value })}/></label>
            <label>Chosen item <input maxLength={500} value={form.item} onChange={event => change(choice.factId, { item: event.target.value })}/></label>
            <label>Chosen price (£{form.basis === "per_unit" ? " per unit" : ""}) <input inputMode="decimal" required={Boolean(form.item.trim())} value={form.chosen}
              onChange={event => change(choice.factId, { chosen: event.target.value })}/></label>
            <button className="btn primary wide" style={{ minHeight: 48 }} type="submit" disabled={busy || recovering}>{busy ? "Saving…" : recovering ? "Finishing the last save…" : "Save choice"}</button>
          </fieldset>
        </form>
      </li>;
    })}</ul>}
  </section>;
}
