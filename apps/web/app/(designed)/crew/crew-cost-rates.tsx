"use client";

import { useEffect, useRef, useState } from "react";
import { Note } from "../designed-ui";
import { useCrewContacts } from "./crew-contacts";

// Q129 (DF-4): the builder's own cost day-rate for each crew member, so job profit can show expected labour.
// Builder-only: the route refuses anyone but the firm's owner, and nothing here is shown to crew or customers.
export const CREW_COST_RATES_PATH = "/api/v2-backend/crew/cost-rates";
export type CrewCostRate = { crewId: string; revision: number; dayRatePence: number };

/** "180", "180.5" or "180.50" pounds to whole pence, exactly; anything else is refused, never rounded. */
export function poundsToPence(text: string): number | null {
  const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/u.exec(text.trim().replace(/^£/u, ""));
  if (!match) return null;
  const pence = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return pence <= 10_000_000 ? pence : null;
}
export const penceToPounds = (pence: number) => `£${Math.floor(pence / 100)}.${String(pence % 100).padStart(2, "0")}`;

const refusals: Record<string, string> = {
  CREW_COST_RATE_INVALID: "Enter a day rate in pounds, such as 180 or 180.50. Nothing was saved.",
  CREW_COST_RATE_VERSION_CONFLICT: "This rate changed in another window. Reload the page and try again. Nothing was saved.",
  CREW_COST_RATE_COMMAND_CONFLICT: "This rate changed in another window. Reload the page and try again. Nothing was saved.",
  FORBIDDEN: "Only the builder who owns the firm can set day rates. Nothing was saved.",
  UNAUTHENTICATED: "You are signed out. Sign in again to set day rates. Nothing was saved.",
};

export function RateRow({ crewId, name, detail, rate, saved }: { crewId: string; name: string; detail: string; rate: CrewCostRate | undefined;
  saved: (rate: CrewCostRate) => void }) {
  const [text, setText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ pence: number; commandId: string } | null>(null);
  const save = async () => {
    const pence = poundsToPence(text);
    if (pence === null) { setMessage(refusals.CREW_COST_RATE_INVALID!); return; }
    // A retry of the same figure keeps its commandId, so it replays rather than adding a revision.
    if (pending.current?.pence !== pence) pending.current = { pence, commandId: crypto.randomUUID() };
    setBusy(true); setMessage(null);
    try {
      const response = await fetch(CREW_COST_RATES_PATH, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "crew-cost-rate.v1", commandId: pending.current.commandId, crewId,
          expectedRevision: rate?.revision ?? 0, dayRatePence: pence }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { setMessage(refusals[data.code] ?? "The day rate could not be saved. Check your connection and try again."); return; }
      pending.current = null; setText(""); saved(data as CrewCostRate);
    } finally { setBusy(false); }
  };
  return <li>
    <strong>{name}</strong>
    {/* Codex P3: two people with the same name are told apart by trade and phone. */}
    <span>{detail}</span>
    <span>{rate ? `${penceToPounds(rate.dayRatePence)} a day` : "No day rate yet"}</span>
    <label>Day rate (£, ex-VAT) for {name}, {detail}<input inputMode="decimal" value={text} onChange={event => setText(event.target.value)} disabled={busy}/></label>
    <button type="button" className="btn small" onClick={() => void save()} disabled={busy || !text.trim()}>Save rate</button>
    {message && <span role="alert">{message}</span>}
  </li>;
}

/** The "Day rates" panel on "Your crew". Only the firm's owner gets the rates; anyone else sees nothing. */
export function CrewCostRates() {
  const { crew, complete } = useCrewContacts();
  const [rates, setRates] = useState<Map<string, CrewCostRate> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let closed = false;
    fetch(CREW_COST_RATES_PATH, { cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status));
        const { rates: rows } = await response.json() as { rates: CrewCostRate[] };
        if (!closed) setRates(new Map(rows.map(row => [row.crewId, row])));
      })
      .catch(() => { if (!closed) setFailed(true); });
    return () => { closed = true; };
  }, []);
  if (failed || !complete || !crew?.length || !rates) return null;
  return <div className="card-body crew-panel">
    <h3>Day rates</h3>
    <Note>What each person costs you for a day, ex-VAT. Only you see these. Job profit uses them to show the expected labour on the plan.</Note>
    <ul className="crew-list" aria-label="Day rates">
      {crew.map(contact => <RateRow key={contact.crewId} crewId={contact.crewId} name={contact.displayName}
        detail={`${contact.trade} · ${contact.phone}`} rate={rates.get(contact.crewId)}
        saved={rate => setRates(current => new Map(current ?? []).set(rate.crewId, rate))}/>)}
    </ul>
  </div>;
}
