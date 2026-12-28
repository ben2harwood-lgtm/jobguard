"use client";

import { useMemo, useRef, useState } from "react";
import { previewPriceList, type ImportedRate, type PriceBookKind, type PriceBookTrade, type PriceListPreview, type PriceListProblem } from "@jobguard/core";
import { Card, Note } from "../designed-ui";
import { kindLabel, priceText, trades, type Rate } from "./prices-form";

const tap = { minWidth: 44, minHeight: 44 } as const;

const listProblems: Record<PriceListProblem, string> = {
  empty: "Paste your price list first, with its headings on the first line.",
  too_long: "That list is too long to read in one go. Paste up to 500 rows at a time.",
  too_many_rows: "That list has more than 500 rows. Paste up to 500 rows at a time.",
  no_name_column: "Complete Works could not find a name column. Give the first line headings, such as Name, Unit, Price.",
  no_price_column: "Complete Works could not find a price column. Give the first line headings, such as Name, Unit, Price.",
  two_columns_for_one_field: "Two columns look like the same thing (such as Price and Cost). Keep one, so nothing is guessed.",
  price_includes_vat: "Your prices include VAT. Your prices here are before VAT, so paste a list without VAT.",
  vat_column: "Your list has a VAT column, so Complete Works cannot tell if the prices include VAT. Paste prices before VAT, without the VAT column.",
  unclosed_quote: "A quote mark (\") is never closed, so the list could not be read safely. Check the list and paste it again.",
  heading_note: "A price or markup heading has a note that changes what the numbers mean, such as (p), (per 100), (EUR) or Markup (£). Give prices in pounds per unit and markup in %, then paste again.",
};
export function listProblemText(problem: PriceListProblem): string { return listProblems[problem]; }

/** The strict price-book-import.v1 command for the rows that are ready. */
export function importCommand(importId: string, rates: readonly ImportedRate[]) {
  return { version: "price-book-import.v1" as const, importId, rates: rates.map(rate => ({ ...rate })) };
}
/**
 * The id for sending these rows. Sending the same rows again keeps it, so an import whose answer was lost is replayed
 * by the price book and never added twice; different rows get a new id.
 */
export function importAttempt(last: { key: string; importId: string } | null, rates: readonly ImportedRate[], newId: () => string) {
  const key = JSON.stringify(rates);
  return last?.key === key ? last : { key, importId: newId() };
}
const readyRates = (preview: PriceListPreview | null) =>
  preview?.ok ? preview.rows.flatMap(row => row.status === "ready" ? [row.rate] : []) : [];

const importCodes: Record<string, string> = {
  PRICE_BOOK_IMPORT_DUPLICATE: "Some of these prices are already in your prices now. Your list has been checked again: look at the rows below.",
  PRICE_BOOK_COMMAND_CONFLICT: "This list was already added in a different form. Your prices have been reloaded: check them before adding again.",
  PRICE_BOOK_INVALID: "Complete Works could not accept these prices. Nothing was added. Check the list and try again.",
  FORBIDDEN: "Only someone who can edit this firm’s quotes can add prices.",
  ORIGIN_FORBIDDEN: "Open Complete Works from its own address to add prices.",
};
/** A failed import: a named refusal added nothing; any other answer may have been kept, so it never says so. */
export function importProblemText(code: string | undefined): string {
  return importCodes[code ?? ""] ?? "Complete Works could not confirm the import. Your prices have been reloaded: check the list. Adding the same rows again will not add them twice.";
}

/**
 * Paste a price list, see what JobGuard reads from every row, then add the rows that are ready in one go. Rows it
 * cannot read plainly stay listed with the reason, to add by hand. Nothing is saved until "Add".
 */
export function ImportPrices({ rates, busy, failed, onAdd, onCancel }: {
  rates: readonly Rate[]; busy: boolean; failed: string;
  onAdd: (command: ReturnType<typeof importCommand>) => void; onCancel: () => void;
}) {
  const [text, setText] = useState(""), [kind, setKind] = useState<PriceBookKind | "">(""), [trade, setTrade] = useState<PriceBookTrade | "">("");
  const [shown, setShown] = useState(false);
  const attempt = useRef<{ key: string; importId: string } | null>(null);
  // Always read against the book as it is now, so a row added meanwhile shows as already in your prices.
  const preview = useMemo(() => shown ? previewPriceList(text, { kind: kind || null, trade: trade || null }, rates) : null,
    [shown, text, kind, trade, rates]);
  const ready = readyRates(preview);
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setShown(false); };
  return <Card title="Add prices from a list" sub="Paste from a spreadsheet or a CSV file. Nothing is saved until you press Add.">
    <div className="card-body form" data-testid="price-import">
      <p className="helper">Put headings on the first line, such as <strong>Name, Kind, Trade, Unit, Price, Markup</strong>. Name and Price are needed. Prices are for one unit, before VAT. A row Complete Works cannot read plainly is left for you to add by hand: nothing is guessed.</p>
      <label>Your price list<textarea style={{ minHeight: 160 }} value={text} disabled={busy} onChange={e => edit(setText)(e.target.value)}
        placeholder={"Name,Kind,Trade,Unit,Price\nDouble socket,item,Electrics,each,65"}/></label>
      <label>Kind, for rows that don’t say<select style={tap} value={kind} disabled={busy} onChange={e => edit(setKind)(e.target.value as PriceBookKind | "")}>
        <option value="">Don’t choose: leave those rows for me</option>{(["item", "labour", "material"] as const).map(k => <option key={k} value={k}>{kindLabel[k]}</option>)}</select></label>
      <label>Trade, for rows that don’t say<select style={tap} value={trade} disabled={busy} onChange={e => edit(setTrade)(e.target.value as PriceBookTrade | "")}>
        <option value="">Don’t choose: leave those rows for me</option>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
      <div className="form-actions" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn" style={tap} disabled={busy} onClick={() => setShown(true)}>Show what Complete Works reads</button>
        <button type="button" className="btn" style={tap} onClick={onCancel}>Cancel</button>
      </div>
      {preview && !preview.ok && <div role="alert"><Note tone="warning">{listProblemText(preview.problem)}</Note></div>}
      {preview?.ok && <div data-testid="import-preview" className="form">
        <p role="status">{ready.length} {ready.length === 1 ? "price is" : "prices are"} ready to add. {preview.rows.length - ready.length} {preview.rows.length - ready.length === 1 ? "row is" : "rows are"} left for you.{preview.ignored.length > 0 ? ` Columns not used: ${preview.ignored.join(", ")}.` : ""}</p>
        {ready.length > 0 && <ul data-testid="import-ready">{ready.map((rate, i) => <li key={i}><strong>{rate.name}</strong> · {kindLabel[rate.kind]} · {rate.trade} · {priceText(rate)}</li>)}</ul>}
        {preview.rows.some(row => row.status === "open") && <div data-testid="import-open"><Note tone="warning">
          <p>Not added (line in your list, and why):</p>
          <ul>{preview.rows.flatMap(row => row.status === "open"
            ? [<li key={row.line}>Line {row.line}: {row.cells.filter(Boolean).join(", ") || "(empty)"}. {row.reasons.join(" ")}</li>] : [])}</ul>
        </Note></div>}
        {failed && <div role="alert"><Note tone="warning">{failed}</Note></div>}
        {ready.length > 0 && <div className="form-actions" style={{ flexWrap: "wrap" }}>
          <button type="button" className="btn primary" style={tap} disabled={busy} onClick={() => {
            attempt.current = importAttempt(attempt.current, ready, () => crypto.randomUUID());
            onAdd(importCommand(attempt.current.importId, ready));
          }}>{busy ? "Adding…" : `Add ${ready.length} ${ready.length === 1 ? "price" : "prices"}`}</button>
        </div>}
      </div>}
    </div>
  </Card>;
}
