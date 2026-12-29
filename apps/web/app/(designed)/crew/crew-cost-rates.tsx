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
const UNCONFIRMED = "Complete Works couldn't tell whether this rate was saved. Press Save rate again: it won't save it twice.";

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

/** Codex round 5: rates merged by revision, so an older read finishing after a save never puts back an older figure. */
export function mergeRates(current: Map<string, CrewCostRate> | null, rows: CrewCostRate[]): Map<string, CrewCostRate> {
  const next = new Map(current ?? []);
  for (const row of rows) if ((next.get(row.crewId)?.revision ?? 0) <= row.revision) next.set(row.crewId, row);
  return next;
}

/** What a save sends. A retry resends this exact command, so it replays instead of adding or replacing a revision. */
export type RateCommand = { pence: number; commandId: string; expectedRevision: number };

/**
 * Codex round 5 P1: which command a press of Save sends. A kept command for the same figure is resent unchanged. A new
 * figure is sent against the revision the builder started from, and if another window has saved since, nothing is
 * sent: the builder is told, and the next press is against the newer revision.
 */
export function nextRateCommand(kept: RateCommand | null, pence: number, started: number | null, current: number,
  id: () => string): { send: RateCommand } | { changed: number } {
  if (kept?.pence === pence) return { send: kept };
  if ((started ?? current) !== current) return { changed: current };
  return { send: { pence, commandId: id(), expectedRevision: current } };
}

/** What a read means for the panel: shown, hidden for good, or hidden with a Try again button until a read works. */
export function panelAfter(answer: ReturnType<typeof ratesAnswer>, first: boolean): "ready" | "switched" | "hidden" | "failed" | "unchecked" {
  if (answer === "switched" || answer === "hidden") return answer;
  if (answer === "failed") return first ? "failed" : "unchecked";
  return "ready";
}

export function RateRow({ crewId, name, detail, rate, saved, concealed = false, bind = "", onSwitched = () => {} }: { crewId: string; name: string; detail: string;
  rate: CrewCostRate | undefined; saved: (rate: CrewCostRate) => void; concealed?: boolean; bind?: string; onSwitched?: () => void }) {
  const [text, setText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<RateCommand | null>(null);
  // Codex round 5 P1: the revision the builder was looking at when they started typing. A newer revision arriving
  // from another window is never replaced silently: the next save says what changed and needs a second press.
  const base = useRef<number | null>(null);
  const edit = (value: string) => {
    if (base.current === null) base.current = rate?.revision ?? 0;
    setText(value);
  };
  const save = async () => {
    const pence = poundsToPence(text);
    if (pence === null) { setMessage(refusals.CREW_COST_RATE_INVALID!); return; }
    const next = nextRateCommand(pending.current, pence, base.current, rate?.revision ?? 0, () => crypto.randomUUID());
    if ("changed" in next) {
      base.current = next.changed;
      setMessage(`This rate changed in another window to ${rate ? penceToPounds(rate.dayRatePence) : "no rate"}. Press Save rate again to replace it with ${penceToPounds(pence)}.`);
      return;
    }
    const command = pending.current = next.send;
    setBusy(true); setMessage(null);
    try {
      const response = await fetch(CREW_COST_RATES_PATH, { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json", [BINDING_HEADER]: bind },
        body: JSON.stringify({ version: "crew-cost-rate.v1", commandId: command.commandId, crewId,
          expectedRevision: command.expectedRevision, dayRatePence: command.pence }) });
      const data = await response.json().catch(() => null) as { code?: string } | null;
      if (response.status === 409 && data?.code === "PRICE_BOOK_SESSION_CHANGED") { onSwitched(); return; }
      // A refused session hides the rates at once (round 5 P1): they belong to whoever loaded the panel.
      if (response.status === 401 || response.status === 403) { onSwitched(); return; }
      if (!response.ok) {
        // A refusal is a known outcome; a server error may or may not have saved, so the command is kept for a retry.
        if (data?.code && refusals[data.code]) { pending.current = null; base.current = null; setMessage(refusals[data.code]!); return; }
        setMessage(UNCONFIRMED);
        return;
      }
      // Codex round 4: only a readable receipt for this rate clears the draft; anything else keeps the command.
      const receipt = rateReceipt(data, crewId, command.pence);
      if (!receipt) { setMessage(UNCONFIRMED); return; }
      pending.current = null; base.current = null; setText(""); saved(receipt);
    } catch {
      setMessage(UNCONFIRMED);
    } finally { setBusy(false); }
  };
  // Keep the draft, starting revision and retry key mounted, with no rate data in the DOM during a check.
  if (concealed) return null;
  return <li>
    <strong>{name}</strong>
    {/* Codex P3: two people with the same name are told apart by trade and phone. */}
    <span>{detail}</span>
    <span>{rate ? `${penceToPounds(rate.dayRatePence)} a day` : "No day rate yet"}</span>
    <label>Day rate (£, ex-VAT) for {name}, {detail}<input inputMode="decimal" value={text} onChange={event => edit(event.target.value)} disabled={busy}/></label>
    <button type="button" className="btn small" onClick={() => void save()} disabled={busy || !text.trim()}>Save rate</button>
    {message && <span role="alert">{message}</span>}
  </li>;
}

type Panel = "loading" | "ready" | "checking" | "unchecked" | "hidden" | "failed" | "switched";

/**
 * The "Day rates" panel on "Your crew". Only the firm's owner gets the rates; anyone else sees nothing. The panel is
 * bound to the session that first loaded it. Coming back to the tab hides the rates until a read confirms the same
 * session (Codex round 5 P1); if that read can't be made, they stay hidden with a Try again button. If this browser
 * has signed out or signed in as someone else meanwhile, the rates are cleared and never shown again until a reload.
 */
export function CrewCostRates() {
  const { crew, complete } = useCrewContacts();
  const [rates, setRates] = useState<Map<string, CrewCostRate> | null>(null);
  const [panel, setPanel] = useState<Panel>("loading");
  const bound = useRef<string | null>(null);
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    let closed = false, generation = 0;
    const load = async () => {
      if (bound.current === "") return; // switched: nothing is read again until a reload
      const mine = ++generation;
      const first = bound.current === null;
      setPanel(first ? "loading" : "checking");
      let answer: ReturnType<typeof ratesAnswer>;
      try {
        const response = await fetch(CREW_COST_RATES_PATH, { cache: "no-store" });
        answer = ratesAnswer(response.status, await response.json().catch(() => null), bound.current);
      } catch { answer = "failed"; }
      if (closed || mine !== generation) return;
      const next = panelAfter(answer, first);
      if (next === "switched") { bound.current = ""; setRates(null); }
      if (typeof answer === "string") { setPanel(next); return; }
      bound.current = answer.session;
      setRates(current => mergeRates(current, answer.rates));
      setPanel("ready");
    };
    reload.current = () => void load();
    void load();
    const stop = onTabReturn(() => void load());
    return () => { closed = true; stop(); };
  }, []);
  const lost = () => { bound.current = ""; setRates(null); setPanel("switched"); };
  if (panel === "switched") return <div className="card-body crew-panel" role="alert"><Note tone="warning">You signed out or signed in as someone else in another window, so day rates are hidden. Reload the page to see your own.</Note></div>;
  const warning = (panel === "failed" || panel === "unchecked") && <div className="card-body crew-panel" role="alert">
    <Note tone="warning">{panel === "failed" ? "Day rates could not load." : "Complete Works couldn't check you're still signed in, so day rates are hidden."}</Note>
    <button type="button" className="btn small" onClick={() => reload.current()}>Try again</button>
  </div>;
  if (!complete || !crew?.length || !rates) return warning;
  const concealed = panel !== "ready";
  return <>
    {warning}
    <div className="card-body crew-panel" hidden={concealed}>
      <h3>Day rates</h3>
      <Note>What each person costs you for a day, ex-VAT. Only you see these. Job profit uses them to show the expected labour on the plan.</Note>
      <ul className="crew-list" aria-label="Day rates">
        {crew.map(contact => <RateRow key={contact.crewId} concealed={concealed} crewId={contact.crewId} name={contact.displayName}
          detail={`${contact.trade} · ${contact.phone}`} rate={rates.get(contact.crewId)}
          bind={bound.current ?? ""} onSwitched={lost}
          saved={rate => setRates(current => mergeRates(current, [rate]))}/>)}
      </ul>
    </div>
  </>;
}
