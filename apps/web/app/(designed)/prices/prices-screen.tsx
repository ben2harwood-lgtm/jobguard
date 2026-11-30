"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PriceBookTrade, PricedLine } from "@jobguard/core";
import { Card, Head, Note, Screen, Shell, Tag } from "../designed-ui";
import { PRICE_BOOK_MAX_PENCE } from "@jobguard/core";
import { attemptFor, blankDraft, commandFor, draftOf, explain, kindLabel, priceText, problems, problemText, saveProblemText, toPence, trades, unconfirmed,
  type Attempt, type Draft, type Rate } from "./prices-form";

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

/** `book` changes whenever the list of prices is reloaded: an answer from the old book is cleared, never shown. */
function CheckLine({ book }: { book: number }) {
  const [description, setDescription] = useState(""), [trade, setTrade] = useState<PriceBookTrade>("Electrics"), [unit, setUnit] = useState("each");
  const [said, setSaid] = useState("");
  const [result, setResult] = useState<PricedLine | null>(null), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const invalidate = useCallback(() => { asked.current += 1; setResult(null); setProblem(""); setBusy(false); }, []);
  useEffect(() => { invalidate(); }, [book, invalidate]);
  const edit = (set: (value: string) => void) => (value: string) => { set(value); invalidate(); };
  async function check() {
    const mine = ++asked.current;
    setResult(null); setProblem("");
    if (!description.trim()) { setProblem("Type a quote line to check, such as “Fit six double sockets”."); return; }
    const saidPence = said.trim() ? toPence(said) : null;
    if (said.trim() && (saidPence === null || saidPence > PRICE_BOOK_MAX_PENCE)) { setProblem("Type the price you said in pounds and pence, such as 75 or 75.50, or leave it empty."); return; }
    setBusy(true);
    try {
      const { lines } = await call<{ lines: PricedLine[] }>(`${API}/price`, { version: "price-book-check.v1",
        lines: [{ description: description.trim(), unit: unit.trim() || null, trade, unitPricePence: saidPence }] });
      if (mine === asked.current) setResult(lines[0] ?? null);
    } catch (error) { if (mine === asked.current) setProblem(problemText((error as PriceRequestError).code)); }
    finally { if (mine === asked.current) setBusy(false); }
  }
  const shown = result && explain(result);
  return <Card title="How your prices fill in a quote" sub="Try a line. Nothing is saved.">
    <div className="card-body form" data-testid="check-line">
      <ol><li>A price you said aloud or typed always wins.</li><li>Otherwise, one of your prices fits a line when it has the same trade and unit and every word of its name is in the line. When several fit, the one whose name matches the most words is used, so “Double socket” beats “Socket”.</li><li>If none fits, two fit equally well, or the line names more than one item (such as “sockets and switches”), it stays “needs a price” for you to fill in. JobGuard never guesses.</li></ol>
      <label>Quote line<input style={tap} value={description} maxLength={500} placeholder="Fit six double sockets in the kitchen" onChange={e => edit(setDescription)(e.target.value)}/></label>
      <label>Trade<select style={tap} value={trade} onChange={e => edit(v => setTrade(v as PriceBookTrade))(e.target.value)}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
      <label>Priced by<input style={tap} value={unit} maxLength={40} onChange={e => edit(setUnit)(e.target.value)}/></label>
      <label>Price you said (£, optional)<input style={tap} inputMode="decimal" value={said} placeholder="Leave empty to use your prices" onChange={e => edit(setSaid)(e.target.value)}/></label>
      <Action onClick={() => void check()} disabled={busy}>{busy ? "Checking…" : "Check this line"}</Action>
      {problem && <Alert>{problem}</Alert>}
      {shown && <div role="status" data-testid="check-result"><Tag tone={shown[0]}>{shown[1]}</Tag><p>{shown[2]}</p></div>}
    </div>
  </Card>;
}

function Prices({ onReloaded }: { onReloaded: () => void }) {
  const [rates, setRates] = useState<Rate[] | null>(null), [loadFailed, setLoadFailed] = useState("");
  const [search, setSearch] = useState(""), [draft, setDraft] = useState<Draft | null>(null), [retiring, setRetiring] = useState<string | null>(null);
  const [done, setDone] = useState(""), [failed, setFailed] = useState(""), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setLoadFailed("");
    try { setRates((await call<{ rates: Rate[] }>(API)).rates); onReloaded(); }
    catch (error) { setRates(null); setLoadFailed(problemText((error as PriceRequestError).code)); }
  }, [onReloaded]);
  const lastAttempt = useRef<Attempt | null>(null);
  useEffect(() => { void load(); }, [load]);
  const term = search.trim().toLowerCase();
  const shown = useMemo(() => (rates ?? []).filter(r => !term || `${r.name} ${r.trade} ${r.unit}`.toLowerCase().includes(term)), [rates, term]);
  const groups = trades.map(trade => [trade, shown.filter(r => r.trade === trade)] as const).filter(([, list]) => list.length > 0);

  async function send(next: Draft, retired: boolean, message: string) {
    setBusy(true); setFailed("");
    // The same change tried again keeps its ids, so a save whose answer was lost is never added twice.
    const attempt = lastAttempt.current = attemptFor(lastAttempt.current, next, retired, () => crypto.randomUUID());
    try {
      await call(API, commandFor(next, attempt.ids, retired));
      lastAttempt.current = null;
      // Reload first, so the list and the checker never show the book from before this save.
      await load();
      setDraft(null); setRetiring(null); setDone(message);
    } catch (error) {
      const code = (error as PriceRequestError).code;
      setFailed(saveProblemText(code));
      if (code === "PRICE_BOOK_VERSION_CONFLICT" || code === "PRICE_BOOK_COMMAND_CONFLICT") {
        lastAttempt.current = null; setDraft(null); setRetiring(null); setDone(""); await load();
      } else if (unconfirmed(code)) await load();
    } finally { setBusy(false); }
  }

  if (loadFailed) return <Alert>{loadFailed}<p><Action onClick={() => void load()}>Try again</Action></p></Alert>;
  if (!rates) return <p role="status">Loading your prices…</p>;
  if (draft) return <RateForm draft={draft} setDraft={setDraft} busy={busy} failed={failed} onCancel={() => { setDraft(null); setFailed(""); }}
    onKeep={() => void send(draft, false, draft.rateId ? `Changed “${draft.name.trim()}”. Quotes that already used the old price keep it.`
      : `Added “${draft.name.trim()}”. Try a quote line in the checker below to see when it is used.`)}/>;
  return <>
    {done && <Status>{done}</Status>}
    {failed && <Alert>{failed}</Alert>}
    <div className="form">
      <label>Search your prices<input type="search" style={tap} value={search} placeholder="socket, tiling, day" onChange={e => setSearch(e.target.value)}/></label>
      <Action primary onClick={() => { setDone(""); setFailed(""); setDraft({ ...blankDraft }); }}>Add a price</Action>
    </div>
    {rates.length === 0 && <Card title="No prices yet"><div className="card-body form"><p>Add the prices you charge, such as an electrician’s day rate or a fitted socket. Then try a quote line in the checker below to see which price it gets.</p><p>A line no price fits stays “needs a price”. Nothing is guessed.</p></div></Card>}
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
  const [book, setBook] = useState(0);
  const reloaded = useCallback(() => setBook(n => n + 1), []);
  return <Screen title="Your prices" active="more">{workspace => <Shell workspace={workspace} title="Your prices" subtitle="The rates JobGuard uses to fill in quote lines you did not price aloud." active="more">
    <div className="form" style={{ overflowWrap: "anywhere" }}>
      <Head kicker="More › Your prices" title="Your prices" text="Practice workspace: made-up firm, nothing is sent or charged."/>
      <div className="form" data-testid="prices-content"><Prices onReloaded={reloaded}/><CheckLine book={book}/></div>
    </div>
  </Shell>}</Screen>;
}
