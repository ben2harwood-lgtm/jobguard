"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { PriceBookTrade, PricedLine } from "@jobguard/core";
import { Card, Head, Note, Screen, Shell, Tag } from "../designed-ui";
import { blankDraft, commandFor, draftOf, kindLabel, pounds, priceText, problems, problemText, trades, type Draft, type Rate } from "./prices-form";

const tap = { minWidth: 44, minHeight: 44 } as const;
const API = "/api/v2-backend/price-book";
class PriceRequestError extends Error { constructor(readonly code: string | undefined) { super(code ?? "UNAVAILABLE"); } }

async function call<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { cache: "no-store", ...(body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  } catch { throw new PriceRequestError(undefined); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new PriceRequestError(data?.code);
  return data as T;
}

function Action({ children, onClick, primary = false, disabled = false, label }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean; label?: string }) {
  return <button type="button" className={primary ? "btn primary" : "btn"} style={tap} onClick={onClick} disabled={disabled} aria-label={label}>{children}</button>;
}
function Status({ children }: { children: ReactNode }) { return <div role="status"><Note>{children}</Note></div>; }
function Alert({ children }: { children: ReactNode }) { return <div role="alert"><Note tone="warning">{children}</Note></div>; }

function RateForm({ draft, setDraft, busy, failed, onKeep, onCancel }: { draft: Draft; setDraft: (d: Draft) => void; busy: boolean; failed: string; onKeep: () => void; onCancel: () => void }) {
  const [tried, setTried] = useState(false);
  const issues = problems(draft);
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  return <Card title={draft.rateId ? `Change “${draft.name || "this price"}”` : "Add a price"} sub={draft.rateId ? "Quotes that already used the old price keep it." : "Used to fill in quote lines you did not price aloud."}>
    <form className="card-body form" data-testid="rate-form" onSubmit={event => { event.preventDefault(); setTried(true); if (!issues.length) onKeep(); }}>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}><legend>What kind of price</legend>
          {(["item", "labour", "material"] as const).map(kind => <label key={kind} style={{ ...tap, display: "flex", flexDirection: "row", alignItems: "center", gap: 10, textAlign: "left" }}>
            <input type="radio" name="kind" style={{ width: 24, height: 24, flex: "0 0 24px", margin: 0 }} checked={draft.kind === kind}
              onChange={() => set({ kind, unit: kind === "labour" ? "day" : ["day", "hour"].includes(draft.unit) ? "each" : draft.unit, markup: kind === "material" ? draft.markup : "0" })}/>
            <span><strong>{kindLabel[kind]}</strong><small>{kind === "item" ? " · a fitted price per unit" : kind === "labour" ? " · a day or hour rate for a trade" : " · your cost plus a markup"}</small></span></label>)}
        </fieldset>
        <label>Trade<select style={tap} value={draft.trade} onChange={e => set({ trade: e.target.value as PriceBookTrade })}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
        <label>Name<input style={tap} value={draft.name} maxLength={100} placeholder="Double socket" onChange={e => set({ name: e.target.value })}/></label>
        <p className="helper">A quote line gets this price only when it uses every word of the name.</p>
        {draft.kind === "labour"
          ? <label>Priced by<select style={tap} value={draft.unit} onChange={e => set({ unit: e.target.value })}><option value="day">Day</option><option value="hour">Hour</option></select></label>
          : <label>Priced by<input style={tap} value={draft.unit} maxLength={40} placeholder="each, m2, m, bag" onChange={e => set({ unit: e.target.value })}/></label>}
        <label>{draft.kind === "material" ? "Your cost (£)" : "Price (£)"}<input style={tap} inputMode="decimal" value={draft.price} onChange={e => set({ price: e.target.value })}/></label>
        {draft.kind === "material" && <label>Markup (%)<input style={tap} inputMode="numeric" value={draft.markup} onChange={e => set({ markup: e.target.value })}/></label>}
        <p className="helper">Net, before VAT.</p>
        {tried && issues.length > 0 && <Alert>{issues.map(i => <p key={i}>{i}</p>)}</Alert>}
        {failed && <Alert>{failed}</Alert>}
        <div className="form-actions" style={{ flexWrap: "wrap" }}>
          <button type="submit" className="btn primary" style={tap}>{busy ? "Saving…" : draft.rateId ? "Keep the change" : "Add this price"}</button>
          <Action onClick={onCancel}>Cancel</Action>
        </div>
      </fieldset>
    </form>
  </Card>;
}

function resultText(result: PricedLine): [string, string, string] {
  if (result.source === "price_book") return ["blue", "From your prices", `Priced from your prices: ${result.rate.name}, ${pounds(result.unitPricePence)}.`];
  if (result.source === "said") return ["", "Your price", `You said ${pounds(result.unitPricePence)}, so your said price is used.`];
  return ["amber", "Needs a price", result.reason === "two_rates_fit"
    ? "Needs a price: more than one of your prices fits this line, so none is picked."
    : "Needs a price: none of your prices fits this line. Nothing is guessed."];
}

function CheckLine() {
  const [description, setDescription] = useState(""), [trade, setTrade] = useState<PriceBookTrade>("Electrics"), [unit, setUnit] = useState("each");
  const [result, setResult] = useState<PricedLine | null>(null), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  async function check() {
    setResult(null); setProblem("");
    if (!description.trim()) { setProblem("Type a quote line to check, such as “Fit six double sockets”."); return; }
    setBusy(true);
    try {
      const { lines } = await call<{ lines: PricedLine[] }>(`${API}/price`, { version: "price-book-check.v1",
        lines: [{ description: description.trim(), unit: unit.trim() || null, trade, unitPricePence: null }] });
      setResult(lines[0] ?? null);
    } catch (error) { setProblem(problemText((error as PriceRequestError).code)); } finally { setBusy(false); }
  }
  const shown = result && resultText(result);
  return <Card title="How your prices fill in a quote" sub="Try a line. Nothing is saved.">
    <div className="card-body form" data-testid="check-line">
      <ol><li>A price you said aloud or typed always wins.</li><li>Otherwise, a line gets one of your prices only when exactly one fits: same trade, every word of its name in the line, and the same unit.</li><li>No fit, or more than one, and the line stays “needs a price” for you to fill in. JobGuard never guesses.</li></ol>
      <label>Quote line<input style={tap} value={description} maxLength={500} placeholder="Fit six double sockets in the kitchen" onChange={e => setDescription(e.target.value)}/></label>
      <label>Trade<select style={tap} value={trade} onChange={e => setTrade(e.target.value as PriceBookTrade)}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
      <label>Priced by<input style={tap} value={unit} maxLength={40} onChange={e => setUnit(e.target.value)}/></label>
      <Action onClick={() => void check()} disabled={busy}>{busy ? "Checking…" : "Check this line"}</Action>
      {problem && <Alert>{problem}</Alert>}
      {shown && <div role="status" data-testid="check-result"><Tag tone={shown[0]}>{shown[1]}</Tag><p>{shown[2]}</p></div>}
    </div>
  </Card>;
}

function Prices() {
  const [rates, setRates] = useState<Rate[] | null>(null), [loadFailed, setLoadFailed] = useState("");
  const [search, setSearch] = useState(""), [draft, setDraft] = useState<Draft | null>(null), [retiring, setRetiring] = useState<string | null>(null);
  const [done, setDone] = useState(""), [failed, setFailed] = useState(""), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setLoadFailed("");
    try { setRates((await call<{ rates: Rate[] }>(API)).rates); } catch (error) { setRates(null); setLoadFailed(problemText((error as PriceRequestError).code)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const term = search.trim().toLowerCase();
  const shown = useMemo(() => (rates ?? []).filter(r => !term || `${r.name} ${r.trade} ${r.unit}`.toLowerCase().includes(term)), [rates, term]);
  const groups = trades.map(trade => [trade, shown.filter(r => r.trade === trade)] as const).filter(([, list]) => list.length > 0);

  async function send(next: Draft, retired: boolean, message: string) {
    setBusy(true); setFailed("");
    try {
      await call(API, commandFor(next, { commandId: crypto.randomUUID(), rateId: crypto.randomUUID() }, retired));
      setDraft(null); setRetiring(null); setDone(message); await load();
    } catch (error) {
      const code = (error as PriceRequestError).code;
      setFailed(problemText(code));
      if (code === "PRICE_BOOK_VERSION_CONFLICT" || code === "PRICE_BOOK_COMMAND_CONFLICT") { setDraft(null); setRetiring(null); setDone(""); await load(); }
    } finally { setBusy(false); }
  }

  if (loadFailed) return <Alert>{loadFailed}<p><Action onClick={() => void load()}>Try again</Action></p></Alert>;
  if (!rates) return <p role="status">Loading your prices…</p>;
  if (draft) return <RateForm draft={draft} setDraft={setDraft} busy={busy} failed={failed} onCancel={() => { setDraft(null); setFailed(""); }}
    onKeep={() => void send(draft, false, draft.rateId ? `Changed “${draft.name.trim()}”. Quotes that already used the old price keep it.`
      : `Added “${draft.name.trim()}”. New quote lines that use every word of the name get this price.`)}/>;
  return <>
    {done && <Status>{done}</Status>}
    {failed && <Alert>{failed}</Alert>}
    <div className="form">
      <label>Search your prices<input type="search" style={tap} value={search} placeholder="socket, tiling, day" onChange={e => setSearch(e.target.value)}/></label>
      <Action primary onClick={() => { setDone(""); setFailed(""); setDraft({ ...blankDraft }); }}>Add a price</Action>
    </div>
    {rates.length === 0 && <Card title="No prices yet"><div className="card-body form"><p>Add the prices you charge, such as an electrician’s day rate or a fitted socket. JobGuard then fills them into quote lines you did not price aloud.</p><p>Until then, every unpriced line stays “needs a price”. Nothing is guessed.</p></div></Card>}
    {rates.length > 0 && groups.length === 0 && <Card title={`Nothing matches “${search.trim()}”`}><p className="card-body">Try another word, or clear the search.</p></Card>}
    {groups.map(([trade, list]) => <Card key={trade} title={trade} sub={`${list.length} ${list.length === 1 ? "price" : "prices"}`}>
      {list.map(rate => <article className="card-body" data-testid="rate-row" key={rate.rateId} style={{ borderTop: "1px solid var(--line)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
          <div><h3 style={{ margin: 0 }}>{rate.name}</h3><p style={{ margin: "4px 0" }}><strong>{priceText(rate)}</strong></p><Tag tone={rate.kind === "labour" ? "blue" : rate.kind === "material" ? "amber" : ""}>{kindLabel[rate.kind]}</Tag></div>
          <div className="form-actions" style={{ flexWrap: "wrap" }}>
            <Action label={`Change ${rate.name}`} disabled={busy} onClick={() => { setDone(""); setFailed(""); setDraft(draftOf(rate)); }}>Change</Action>
            <Action label={`Stop using ${rate.name}`} disabled={busy} onClick={() => { setFailed(""); setRetiring(rate.rateId); }}>Stop using</Action>
          </div>
        </div>
        {retiring === rate.rateId && <div role="dialog" aria-label={`Stop using ${rate.name}`} className="form" style={{ marginTop: 8 }}>
          <Note tone="warning">New quote lines will no longer get this price. Quotes that already used it keep it.</Note>
          <div className="form-actions" style={{ flexWrap: "wrap" }}>
            <Action primary disabled={busy} onClick={() => void send(draftOf(rate), true, `Stopped using “${rate.name}”.`)}>Stop using it</Action>
            <Action onClick={() => setRetiring(null)}>Keep it</Action>
          </div>
        </div>}
      </article>)}
    </Card>)}
  </>;
}

export function DesignedPrices() {
  return <Screen title="Your prices" active="more">{workspace => <Shell workspace={workspace} title="Your prices" subtitle="The rates JobGuard uses to fill in quote lines you did not price aloud." active="more">
    <div className="form" style={{ overflowWrap: "anywhere" }}>
      <Head kicker="More › Your prices" title="Your prices" text="Practice workspace: made-up firm, nothing is sent or charged."/>
      <div className="form" data-testid="prices-content"><Prices/><CheckLine/></div>
    </div>
  </Shell>}</Screen>;
}
