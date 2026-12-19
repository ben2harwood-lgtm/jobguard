"use client";

import { parsePoundsToPence } from "@jobguard/core";
import { useState, type FormEvent } from "react";
import { Card, Empty, Note, RailIcon, Tag, money } from "../designed-ui";
import { exampleRates, trades, units, type Rate } from "./fixture";
import styles from "./price-book.module.css";

type RateDetails = Pick<Rate, "trade" | "description" | "unit" | "pricePence">;

function RateForm({ rate, save, cancel }: { rate?: Rate; save: (details: RateDetails) => void; cancel: () => void }) {
  const [error, setError] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const trade = trades.find(value => value === values.get("trade"));
    const unit = units.find(value => value === values.get("unit"));
    const description = String(values.get("description")).trim();
    if (!trade || !unit || !description) {
      setError("Enter a description and choose a trade and unit.");
      return;
    }
    try {
      const pricePence = parsePoundsToPence(String(values.get("price")).trim());
      save({ trade, description, unit, pricePence });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Check the price in pounds.");
    }
  }

  return <form className={`form ${styles.editor}`} aria-label={rate ? "Edit rate" : "Add rate"} onSubmit={submit}>
    <div className={styles.fields}>
      <label className={styles.description}>Description<input name="description" autoFocus required maxLength={120} defaultValue={rate?.description}/></label>
      <label>Trade<select name="trade" required defaultValue={rate?.trade ?? ""}>
        <option value="" disabled>Choose a trade</option>
        {trades.map(trade => <option key={trade}>{trade}</option>)}
      </select></label>
      <label>Unit<select name="unit" required defaultValue={rate?.unit ?? ""}>
        <option value="" disabled>Choose a unit</option>
        {units.map(unit => <option key={unit}>{unit}</option>)}
      </select></label>
      <label>Price per unit (£)<input name="price" inputMode="decimal" placeholder="0.00" required maxLength={14}
        defaultValue={rate && (rate.pricePence / 100).toFixed(2)}/></label>
    </div>
    {error && <div role="alert"><Note tone="warning">{error}</Note></div>}
    <div className={styles.actions}>
      <button className="btn primary" type="submit">{rate ? "Save changes" : "Add rate"}</button>
      <button className="btn" type="button" onClick={cancel}>Cancel</button>
    </div>
  </form>;
}

function PriceBook({ initialRates }: { initialRates: readonly Rate[] }) {
  const [rates, setRates] = useState(initialRates);
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<number | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const query = search.trim().toLowerCase();
  const results = rates.filter(rate => [rate.trade, rate.description, rate.unit].some(value => value.toLowerCase().includes(query)));

  function addRate(details: RateDetails) {
    setRates(previous => [...previous, { id: previous.length + 1, ...details }]);
    setSearch("");
    setEditor(null);
    setNotice("Rate added in this preview.");
  }

  function editRate(id: number, details: RateDetails) {
    setRates(previous => previous.map(rate => rate.id === id ? { ...rate, ...details } : rate));
    setSearch("");
    setEditor(null);
    setNotice("Rate updated in this preview.");
  }

  function toggleRetired(rate: Rate) {
    setRates(previous => previous.map(item => item.id === rate.id ? { ...item, retired: !item.retired } : item));
    setNotice(rate.retired ? "Rate restored in this preview." : "Rate retired in this preview.");
  }

  return <>
    <div className={styles.toolbar}>
      <label>Search rates<input type="search" placeholder="Try skirting or plumbing" value={search}
        onChange={event => { setSearch(event.target.value); setEditor(null); setNotice(""); }}/></label>
      {editor !== "new" && <button className="btn primary" type="button" onClick={() => setEditor("new")}>
        <RailIcon name="plus"/>Add rate
      </button>}
    </div>
    {editor === "new" && <Card title="Add a rate"><div className="card-body">
      <RateForm save={addRate} cancel={() => setEditor(null)}/>
    </div></Card>}
    <p role="status" className={styles.notice}>{notice || `${results.length} ${results.length === 1 ? "rate" : "rates"}`}</p>
    {results.length === 0 ? <Card title={rates.length ? "No matching rates" : "No rates yet"}>
      <Empty title={rates.length ? "Try another search" : "Add your first rate"}
        text={rates.length ? "Search by description, trade or unit." : "Choose Add rate to start your price book."}>
        {rates.length > 0 && <button className="btn" type="button" onClick={() => setSearch("")}>Clear search</button>}
      </Empty>
    </Card> : <div>
      {trades.map(trade => {
        const tradeRates = results.filter(rate => rate.trade === trade);
        if (!tradeRates.length) return null;
        return <Card key={trade} title={trade}>
          <ul className={styles.rates} aria-label={`${trade} rates`}>
            {tradeRates.map(rate => <li key={rate.id} className={rate.retired ? styles.retired : undefined}>
              <div className={styles.row}>
                <h3>{rate.description} {rate.retired && <Tag>Retired</Tag>}</h3>
                <p className={styles.price}><strong>{money(rate.pricePence)}</strong> / {rate.unit}</p>
                <div className={styles.actions}>
                  {!rate.retired && <button className="btn" type="button" aria-label={`Edit ${rate.description}`}
                    onClick={() => setEditor(rate.id)}>Edit</button>}
                  <button className="btn" type="button" aria-label={`${rate.retired ? "Restore" : "Retire"} ${rate.description}`}
                    onClick={() => { setEditor(null); toggleRetired(rate); }}>{rate.retired ? "Restore" : "Retire"}</button>
                </div>
              </div>
              {editor === rate.id && <RateForm rate={rate} save={details => editRate(rate.id, details)} cancel={() => setEditor(null)}/>}
            </li>)}
          </ul>
        </Card>;
      })}
    </div>}
  </>;
}

export function PriceBookMock() {
  const [preview, setPreview] = useState("Example");

  return <div className="rr-app rr-is-inner">
    <main className={`content ${styles.priceBook}`} id="main">
      <header className={styles.header}>
        <h1>Your prices</h1>
        <p>Manage the rates you use when pricing a quote.</p>
      </header>
      <div className="rr-inner-content form">
        <Note>Fictional rates. Changes in this preview reset when you reload or switch preview state.</Note>
        {preview === "Problem" ? <Card title="Couldn’t open your prices">
          <div className={`card-body ${styles.editor}`}>
            <div role="alert"><Note tone="warning">No rates changed. Try opening the example again.</Note></div>
            <button className="btn" type="button" onClick={() => setPreview("Example")}>Try again</button>
          </div>
        </Card> : <PriceBook key={preview} initialRates={preview === "Example" ? exampleRates : []}/>}
        <label className={styles.preview}>Preview state<select value={preview} onChange={event => setPreview(event.target.value)}>
          <option>Example</option>
          <option>Empty price book</option>
          <option>Problem</option>
        </select></label>
      </div>
    </main>
  </div>;
}
