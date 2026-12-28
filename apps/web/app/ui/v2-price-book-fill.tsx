"use client";
import * as React from "react";
import { useState } from "react";
import type { PricedLine, QuoteLine } from "@jobguard/core";
import { bookFill, fillNotice, fillRequest, linesToFill, type BookFill } from "./v2-price-book-fill-model";

// V2-Q93, V2 only (the quote editor shows it on a V2 room-layout quote). Fills open prices from the builder's own
// price book into the draft on screen. Nothing is saved until the builder saves the quote as usual.
// While a fill is out, the editor holds saving and editing (onBusy), so a save cannot replace the lines a fill lands on.
export function V2PriceBookFill({ lines, onFill, disabled = false, onBusy }: { lines: readonly QuoteLine[];
  onFill: (fill: BookFill) => void; disabled?: boolean; onBusy?: (busy: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const open = linesToFill(lines).length;
  async function fill() {
    setBusy(true);
    onBusy?.(true);
    setNotice("");
    try {
      const response = await fetch("/api/v2-backend/price-book/price", { method: "POST", cache: "no-store",
        headers: { "content-type": "application/json" }, body: JSON.stringify(fillRequest(lines)) });
      if (!response.ok) throw new Error("unavailable");
      const body = await response.json() as { lines?: PricedLine[] };
      const result = bookFill(lines, body.lines ?? []);
      onFill(result);
      setNotice(fillNotice(result));
    } catch {
      setNotice("Your price book could not be read. Nothing was changed. Try again.");
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }
  if (open === 0 && !notice) return null;
  return <section className="price-book-fill" aria-label="Your price book">
    {open > 0 && <button disabled={busy || disabled} onClick={() => void fill()}>Fill prices from your price book</button>}
    {notice && <p role="status" data-testid="price-book-fill-notice">{notice}</p>}
  </section>;
}
