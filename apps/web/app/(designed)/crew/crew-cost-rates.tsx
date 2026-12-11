"use client";

import { useEffect, useRef, useState } from "react";
import { Note, onTabReturn } from "../designed-ui";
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

/** The price book's session header: a save is refused unless it comes from the session that loaded the panel. */
const BINDING_HEADER = "x-price-book-session";
const UNCONFIRMED = "JobGuard couldn't tell whether this rate was saved. Press Save rate again: it won't save it twice.";

/** A save's answer, only if it is this person's rate at the figure sent. Anything else leaves the outcome unknown. */
export function rateReceipt(data: unknown, crewId: string, pence: number): CrewCostRate | null {
  const rate = data as Partial<CrewCostRate> | null;
  return rate && typeof rate === "object" && rate.crewId === crewId && rate.dayRatePence === pence
    && Number.isInteger(rate.revision) && rate.revision! >= 1 ? rate as CrewCostRate : null;
}

/** What a rates read means for the panel: the rates, nothing to show (not the owner), or another session's answer. */
export function ratesAnswer(status: number, body: unknown, bind: string | null): { rates: CrewCostRate[]; session: string } | "hidden" | "switched" | "failed" {
  if (status === 401 || status === 403 || status === 404) return bind === null ? "hidden" : "switched";
  if (status !== 200 || !body || typeof body !== "object") return "failed";
  const view = body as { rates?: CrewCostRate[]; session?: string };
  if (!Array.isArray(view.rates) || typeof view.session !== "string") return "failed";
  if (bind !== null && view.session !== bind) return "switched";
  return { rates: view.rates, session: view.session };
}

export function RateRow({ crewId, name, detail, rate, saved, bind = "", onSwitched = () => {} }: { crewId: string; name: string; detail: string;
  rate: CrewCostRate | undefined; saved: (rate: CrewCostRate) => void; bind?: string; onSwitched?: () => void }) {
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
      const response = await fetch(CREW_COST_RATES_PATH, { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json", [BINDING_HEADER]: bind },
        body: JSON.stringify({ version: "crew-cost-rate.v1", commandId: pending.current.commandId, crewId,
          expectedRevision: rate?.revision ?? 0, dayRatePence: pence }) });
      const data = await response.json().catch(() => null) as { code?: string } | null;
      if (response.status === 409 && data?.code === "PRICE_BOOK_SESSION_CHANGED") { onSwitched(); return; }
      if (!response.ok) {
        // A refusal is a known outcome; a server error may or may not have saved, so the command is kept for a retry.
        setMessage(data?.code && refusals[data.code] ? refusals[data.code]! : UNCONFIRMED);
        return;
      }
      // Codex round 4: only a readable receipt for this rate clears the draft; anything else keeps the command.
      const receipt = rateReceipt(data, crewId, pence);
      if (!receipt) { setMessage(UNCONFIRMED); return; }
      pending.current = null; setText(""); saved(receipt);
    } catch {
      setMessage(UNCONFIRMED);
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

/**
 * The "Day rates" panel on "Your crew". Only the firm's owner gets the rates; anyone else sees nothing. The panel is
 * bound to the session that first loaded it: coming back to the tab reads again, and if this browser has signed out
 * or signed in as someone else meanwhile, the rates are cleared at once and never shown again (Codex round 4 P1).
 */
export function CrewCostRates() {
  const { crew, complete } = useCrewContacts();
  const [rates, setRates] = useState<Map<string, CrewCostRate> | null>(null);
  const [failed, setFailed] = useState(false), [switched, setSwitched] = useState(false);
  const bound = useRef<string | null>(null);
  useEffect(() => {
    let closed = false, generation = 0;
    const load = async () => {
      if (bound.current === "") return; // switched: nothing is read again until a reload
      const mine = ++generation;
      try {
        const response = await fetch(CREW_COST_RATES_PATH, { cache: "no-store" });
        const answer = ratesAnswer(response.status, await response.json().catch(() => null), bound.current);
        if (closed || mine !== generation) return;
        if (answer === "switched") { bound.current = ""; setRates(null); setSwitched(true); return; }
        if (answer === "hidden" || answer === "failed") { if (bound.current === null) setFailed(true); return; }
        bound.current = answer.session;
        setRates(new Map(answer.rates.map(row => [row.crewId, row])));
      } catch { if (!closed && mine === generation && bound.current === null) setFailed(true); }
    };
    void load();
    const stop = onTabReturn(() => void load());
    return () => { closed = true; stop(); };
  }, []);
  const lost = () => { bound.current = ""; setRates(null); setSwitched(true); };
  if (switched) return <div className="card-body crew-panel" role="alert"><Note tone="warning">You signed out or signed in as someone else in another window, so day rates are hidden. Reload the page to see your own.</Note></div>;
  if (failed || !complete || !crew?.length || !rates) return null;
  return <div className="card-body crew-panel">
    <h3>Day rates</h3>
    <Note>What each person costs you for a day, ex-VAT. Only you see these. Job profit uses them to show the expected labour on the plan.</Note>
    <ul className="crew-list" aria-label="Day rates">
      {crew.map(contact => <RateRow key={contact.crewId} crewId={contact.crewId} name={contact.displayName}
        detail={`${contact.trade} · ${contact.phone}`} rate={rates.get(contact.crewId)}
        bind={bound.current ?? ""} onSwitched={lost}
        saved={rate => setRates(current => new Map(current ?? []).set(rate.crewId, rate))}/>)}
    </ul>
  </div>;
}
