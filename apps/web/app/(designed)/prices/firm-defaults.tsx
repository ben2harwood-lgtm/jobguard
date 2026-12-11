"use client";

import { useCallback, useEffect, useState } from "react";
import { PRICE_BOOK_MAX_MARKUP_BASIS_POINTS } from "@jobguard/core";
import { Card, Note } from "../designed-ui";
import { percentText, toBasisPoints } from "./prices-form";

const API = "/api/v2-backend/firm/defaults";
const tap = { minWidth: 44, minHeight: 44 } as const;

/** Q147 (DF-16): the firm's own defaults, as the route returns them. They only pre-fill forms the builder still saves. */
export type FirmDefaults = { revision: number; markupBasisPoints: number; depositBasisPoints: number | null; daysToPay: number | null };
type Form = { markup: string; deposit: string; days: string };

/** The form's text as a v2-firm-default.v1 command's figures, or the first problem in plain words. Nothing is rounded. */
export function defaultsCommand(form: Form): { markupBasisPoints: number; depositBasisPoints: number | null; daysToPay: number | null } | { problem: string } {
  const markup = toBasisPoints(form.markup || "0");
  if (markup === null || markup > PRICE_BOOK_MAX_MARKUP_BASIS_POINTS) return { problem: "Enter a markup from 0 to 500%, with at most two decimal places." };
  const deposit = form.deposit.trim() ? toBasisPoints(form.deposit) : null;
  if (deposit !== null && (deposit < 1 || deposit > 10_000) || form.deposit.trim() && deposit === null) {
    return { problem: "Enter a deposit from 0.01 to 100%, or leave it empty for no deposit." };
  }
  const days = form.days.trim();
  if (days && !/^(0|[1-9]\d{0,2})$/u.test(days) || Number(days) > 365) return { problem: "Enter days to pay from 0 to 365, or leave it empty." };
  return { markupBasisPoints: markup, depositBasisPoints: deposit, daysToPay: days ? Number(days) : null };
}

export function formOf(defaults: FirmDefaults | null): Form {
  return defaults ? { markup: percentText(defaults.markupBasisPoints),
    deposit: defaults.depositBasisPoints === null ? "" : percentText(defaults.depositBasisPoints),
    days: defaults.daysToPay === null ? "" : String(defaults.daysToPay) } : { markup: "0", deposit: "", days: "" };
}

/** Owner-only. Anyone else gets nothing from the route, and the panel stays hidden. */
export function FirmDefaultsPanel({ onDefaults }: { onDefaults: (defaults: FirmDefaults | null) => void }) {
  const [loaded, setLoaded] = useState<{ defaults: FirmDefaults | null } | null>(null);
  const [form, setForm] = useState<Form>(formOf(null)), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  // One command per change, kept until the save is answered, so a retry after a lost answer replays instead of saving twice.
  const [pending, setPending] = useState<{ commandId: string; body: string } | null>(null);
  const load = useCallback(async () => {
    try {
      const response = await fetch(API, { cache: "no-store" });
      if (!response.ok) { setLoaded(null); return; }
      const view = await response.json() as { defaults: FirmDefaults | null };
      setLoaded(view); setForm(formOf(view.defaults)); onDefaults(view.defaults);
    } catch { setLoaded(null); }
  }, [onDefaults]);
  useEffect(() => { void load(); }, [load]);
  if (!loaded) return null;
  const save = async () => {
    const figures = defaultsCommand(form);
    if ("problem" in figures) { setMessage(figures.problem); return; }
    const body = JSON.stringify({ version: "v2-firm-default.v1", expectedRevision: loaded.defaults?.revision ?? 0, ...figures });
    const commandId = pending && pending.body === body ? pending.commandId : crypto.randomUUID();
    setPending({ commandId, body }); setBusy(true); setMessage("");
    try {
      const response = await fetch(API, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...JSON.parse(body), commandId }) });
      if (response.status === 409) { setPending(null); setMessage("Your defaults were changed somewhere else. Here they are now; check them and save again."); await load(); return; }
      if (!response.ok) { setMessage("JobGuard couldn't save your defaults. Nothing has changed. Try again."); return; }
      setPending(null);
      const view = await response.json() as { defaults: FirmDefaults };
      setLoaded(view); setForm(formOf(view.defaults)); onDefaults(view.defaults); setMessage("Saved. New prices and new payment schedules start from these.");
    } catch {
      setMessage("JobGuard couldn't tell whether your defaults were saved. Press Save again: it won't save them twice.");
    } finally { setBusy(false); }
  };
  return <Card title="Your defaults" sub="Only fills in new forms. Prices, quotes, schedules and invoices you already have never change.">
    <form className="card-body form" data-testid="firm-defaults" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <label>Markup on a new material (%)<input style={tap} inputMode="decimal" value={form.markup} onChange={e => setForm({ ...form, markup: e.target.value })}/></label>
        <label>Deposit on acceptance (%)<input style={tap} inputMode="decimal" placeholder="No deposit" value={form.deposit} onChange={e => setForm({ ...form, deposit: e.target.value })}/></label>
        <label>Days to pay<input style={tap} inputMode="numeric" placeholder="Not set" value={form.days} onChange={e => setForm({ ...form, days: e.target.value })}/></label>
        <p>VAT is set with your VAT registration, not here.</p>
        <button type="submit" className="btn primary" style={tap}>Save defaults</button>
      </fieldset>
      {message && <div role="status"><Note>{message}</Note></div>}
    </form>
  </Card>;
}
