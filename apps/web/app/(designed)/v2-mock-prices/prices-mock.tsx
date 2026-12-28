"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Card, Head, Note, Shell, Tag } from "../designed-ui";
import { examples, exampleRates, firm, kindLabel, practice, priceText, states, trades, type Kind, type Rate, type State, type Trade } from "./fixture";

const tap = { minWidth: 44, minHeight: 44 } as const;
function Action({ children, onClick, primary = false, disabled = false, label }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean; label?: string }) {
  return <button type="button" className={primary ? "btn primary" : "btn"} style={tap} onClick={onClick} disabled={disabled} aria-label={label}>{children}</button>;
}
function Status({ children }: { children: ReactNode }) { return <div role="status"><Note>{children}</Note></div>; }

type Draft = { id: string | null; kind: Kind; trade: Trade; name: string; unit: string; price: string; markup: string };
const blank: Draft = { id: null, kind: "item", trade: "Electrics", name: "", unit: "each", price: "", markup: "0" };

/** The checks #1129's price-book.v1 makes, said in plain words before anything is kept. */
function problems(draft: Draft): string[] {
  const out: string[] = [];
  if (!draft.name.trim()) out.push("Give the price a name, such as “Double socket”.");
  if (!draft.unit.trim()) out.push("Say what it is priced by, such as each, m2 or day.");
  if (draft.kind === "labour" && !["day", "hour"].includes(draft.unit.trim().toLowerCase())) out.push("Labour is priced by the day or the hour.");
  const price = Number(draft.price);
  if (!/^\d+(\.\d{1,2})?$/.test(draft.price.trim())) out.push("Type the price in pounds and pence, such as 65 or 65.50.");
  else if (price > 100000) out.push("A price can be at most £100,000 a unit.");
  if (draft.kind === "material" && (!/^\d+$/.test(draft.markup.trim()) || Number(draft.markup) > 500)) out.push("Markup is a whole percentage from 0 to 500.");
  return out;
}

function RateForm({ draft, setDraft, onKeep, onCancel, failing }: { draft: Draft; setDraft: (d: Draft) => void; onKeep: () => void; onCancel: () => void; failing: boolean }) {
  const [tried, setTried] = useState(false);
  const issues = problems(draft);
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  return <Card title={draft.id ? `Change “${draft.name || "this price"}”` : "Add a price"} sub={draft.id ? "Keeps the old price as history. Quotes already sent are not changed." : "Used to fill in quote lines you did not price aloud."}>
    <div className="card-body form" data-testid="rate-form">
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}><legend>What kind of price</legend>
        {(["item", "labour", "material"] as const).map(kind => <label key={kind} style={{ ...tap, display: "flex", flexDirection: "row", alignItems: "center", gap: 10, textAlign: "left" }}>
          <input type="radio" name="kind" style={{ width: 24, height: 24, flex: "0 0 24px", margin: 0 }} checked={draft.kind === kind} onChange={() => set({ kind, unit: kind === "labour" ? "day" : draft.unit === "day" || draft.unit === "hour" ? "each" : draft.unit, markup: kind === "material" ? draft.markup : "0" })}/>
          <span><strong>{kindLabel[kind]}</strong><small>{kind === "item" ? " · a fitted price per unit" : kind === "labour" ? " · a day or hour rate for a trade" : " · your cost plus a markup"}</small></span></label>)}
      </fieldset>
      <label>Trade<select style={tap} value={draft.trade} onChange={e => set({ trade: e.target.value as Trade })}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
      <label>Name<input style={tap} value={draft.name} placeholder="Double socket" onChange={e => set({ name: e.target.value })}/></label>
      <p className="helper">A quote line gets this price only when it uses every word of the name.</p>
      {draft.kind === "labour"
        ? <label>Priced by<select style={tap} value={draft.unit} onChange={e => set({ unit: e.target.value })}><option value="day">Day</option><option value="hour">Hour</option></select></label>
        : <label>Priced by<input style={tap} value={draft.unit} placeholder="each, m2, m, bag" onChange={e => set({ unit: e.target.value })}/></label>}
      <label>{draft.kind === "material" ? "Your cost (£)" : "Price (£)"}<input style={tap} inputMode="decimal" value={draft.price} onChange={e => set({ price: e.target.value })}/></label>
      {draft.kind === "material" && <label>Markup (%)<input style={tap} inputMode="numeric" value={draft.markup} onChange={e => set({ markup: e.target.value })}/></label>}
      <p className="helper">Net, before VAT.</p>
      {tried && issues.length > 0 && <div role="alert"><Note tone="warning">{issues.map(i => <p key={i}>{i}</p>)}</Note></div>}
      {tried && failing && issues.length === 0 && <div role="alert"><Note tone="warning">Your price could not be kept. Nothing was changed. Check your connection and try again.</Note></div>}
      <div className="form-actions" style={{ flexWrap: "wrap" }}>
        <Action primary onClick={() => { setTried(true); if (!issues.length && !failing) onKeep(); }}>{draft.id ? "Keep the change" : "Add this price"}</Action>
        <Action onClick={onCancel}>Cancel</Action>
      </div>
    </div>
  </Card>;
}

function Prices({ start, failing }: { start: readonly Rate[]; failing: boolean }) {
  const [rates, setRates] = useState<Rate[]>([...start]);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [retiring, setRetiring] = useState<string | null>(null);
  const [done, setDone] = useState("");
  const live = rates.filter(r => !r.retired), retired = rates.filter(r => r.retired);
  const term = search.trim().toLowerCase();
  const shown = useMemo(() => live.filter(r => !term || `${r.name} ${r.trade} ${r.unit}`.toLowerCase().includes(term)), [live, term]);
  const groups = trades.map(trade => [trade, shown.filter(r => r.trade === trade)] as const).filter(([, list]) => list.length > 0);

  function keep() {
    if (!draft) return;
    const pence = Math.round(Number(draft.price) * 100), markupPercent = draft.kind === "material" ? Number(draft.markup) : 0;
    const values = { kind: draft.kind, trade: draft.trade, name: draft.name.trim(), unit: draft.unit.trim().toLowerCase(), pence, markupPercent };
    if (draft.id) {
      setRates(all => all.map(r => r.id === draft.id ? { ...r, ...values, revision: r.revision + 1, earlier: [...(r.earlier ?? []), priceText(r)] } : r));
      setDone(`Changed “${values.name}” in this preview. The earlier price stays in its history, and quotes already sent keep the old price.`);
    } else {
      setRates(all => [...all, { id: `new-${all.length + 1}`, revision: 1, retired: false, ...values }]);
      setDone(`Added “${values.name}” in this preview. New quote lines that use every word of the name get this price.`);
    }
    setDraft(null);
  }

  if (draft) return <RateForm draft={draft} setDraft={setDraft} failing={failing} onKeep={keep} onCancel={() => setDraft(null)}/>;
  return <>
    {done && <Status>{done}</Status>}
    <div className="form">
      <label>Search your prices<input type="search" style={tap} value={search} placeholder="socket, tiling, day" onChange={e => setSearch(e.target.value)}/></label>
      <Action primary onClick={() => { setDone(""); setDraft({ ...blank }); }}>Add a price</Action>
    </div>
    {live.length === 0 && <Card title="No prices yet"><div className="card-body form"><p>Add the prices you charge, such as an electrician’s day rate or a fitted socket. Complete Works then fills them into quote lines you did not price aloud.</p><p>Until then, every unpriced line stays “needs a price”. Nothing is guessed.</p></div></Card>}
    {live.length > 0 && groups.length === 0 && <Card title={`Nothing matches “${search.trim()}”`}><p className="card-body">Try another word, or clear the search.</p></Card>}
    {groups.map(([trade, list]) => <Card key={trade} title={trade} sub={`${list.length} ${list.length === 1 ? "price" : "prices"}`}>
      {list.map(rate => <article className="card-body" data-testid="rate-row" key={rate.id} style={{ borderTop: "1px solid var(--line)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
          <div><h3 style={{ margin: 0 }}>{rate.name}</h3><p style={{ margin: "4px 0" }}><strong>{priceText(rate)}</strong></p><Tag tone={rate.kind === "labour" ? "blue" : rate.kind === "material" ? "amber" : ""}>{kindLabel[rate.kind]}</Tag></div>
          <div className="form-actions" style={{ flexWrap: "wrap" }}>
            <Action label={`Change ${rate.name}`} onClick={() => { setDone(""); setDraft({ id: rate.id, kind: rate.kind, trade: rate.trade, name: rate.name, unit: rate.unit, price: (rate.pence / 100).toFixed(2), markup: String(rate.markupPercent) }); }}>Change</Action>
            <Action label={`Stop using ${rate.name}`} onClick={() => setRetiring(rate.id)}>Stop using</Action>
          </div>
        </div>
        {(rate.earlier?.length ?? 0) > 0 && <details data-testid="earlier-prices"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>Earlier prices ({rate.earlier!.length})<span className="sr-only"> for {rate.name}</span></summary>
          {[...rate.earlier!].reverse().map((text, i) => <p key={i}>{text} · kept for quotes that used it</p>)}
        </details>}
        {retiring === rate.id && <div role="dialog" aria-label={`Stop using ${rate.name}`} className="form" style={{ marginTop: 8 }}>
          <Note tone="warning">New quote lines will no longer get this price. Quotes that already used it keep it.</Note>
          <div className="form-actions" style={{ flexWrap: "wrap" }}>
            <Action primary onClick={() => { setRates(all => all.map(r => r.id === rate.id ? { ...r, retired: true, revision: r.revision + 1 } : r)); setRetiring(null); setDone(`Stopped using “${rate.name}” in this preview.`); }}>Stop using it</Action>
            <Action onClick={() => setRetiring(null)}>Keep it</Action>
          </div>
        </div>}
      </article>)}
    </Card>)}
    {retired.length > 0 && <details className="card card-body"><summary style={{ minHeight: 44, display: "flex", alignItems: "center" }}>Prices you stopped using ({retired.length})</summary>
      {retired.map(rate => <p key={rate.id}>{rate.name} · {rate.trade} · {priceText(rate)} · kept for quotes that used it</p>)}
    </details>}
  </>;
}

function HowItWorks() {
  return <Card title="How your prices fill in a quote" sub="Fixed examples · the rule, not a live check">
    <div className="card-body form">
      <ol><li>A price you said aloud or typed always wins.</li><li>Otherwise, a line gets one of your prices only when exactly one fits: same trade, every word of its name in the line, and the same unit.</li><li>No fit, or two that fit, and the line stays “needs a price” for you to fill in. Complete Works never guesses.</li></ol>
      {examples.map(example => <article key={example.line} data-testid="price-example" className="card-body" style={{ borderTop: "1px solid var(--line)" }}>
        <p><strong>“{example.line}”</strong> · {example.trade} · {example.unit}</p><Tag tone={example.tone}>{example.tone === "amber" ? "Needs a price" : example.tone === "blue" ? "From your prices" : "Your price"}</Tag><p>{example.result}</p>
      </article>)}
    </div>
  </Card>;
}

export function PricesMock() {
  const [view, setView] = useState<State>("Example");
  const content = <div className="form" style={{ overflowWrap: "anywhere" }}>
    <div className="form"><label>Preview state<select value={view} style={tap} onChange={e => setView(e.target.value as State)}>{states.map(s => <option key={s}>{s}</option>)}</select></label></div>
    <Note><strong>{practice}</strong><p>Clickable mock-up · fictional prices only. Changes stay in this preview and reset on reload.</p></Note>
    <Head kicker="More › Your prices" title="Your prices" text={`${firm} · the rates Complete Works uses to fill in quote lines`}/>
    <div key={view} className="form" data-testid="screen-content">
      {view === "Problem"
        ? <div role="alert"><Note tone="warning">Your prices could not load. Nothing was changed. Try again in a moment.</Note><Action onClick={() => setView("Example")}>Try again</Action></div>
        : <Prices start={view === "Empty" ? [] : exampleRates} failing={view === "Saving failed"}/>}
      {view !== "Problem" && <HowItWorks/>}
    </div>
  </div>;
  return <Shell workspace={null} title="Your prices mock-up" subtitle="V2-Q92-UI · fixture-only preview" active="more" staticChrome>{content}</Shell>;
}
