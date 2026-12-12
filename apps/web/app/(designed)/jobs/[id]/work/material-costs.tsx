"use client";

import { useEffect, useRef, useState } from "react";
import type { MaterialCostView } from "@jobguard/api/workspace";
import { Note, onJobRefresh } from "../../../designed-ui";

/** Whole pence to "£1,234.56". Display only: the amounts come checked as GBP Money v1 from the server. */
export function pounds(pence: number): string {
  const sign = pence < 0 ? "-" : "";
  const whole = Math.abs(pence);
  return `${sign}£${Math.floor(whole / 100).toLocaleString("en-GB")}.${String(whole % 100).padStart(2, "0")}`;
}

const reasons: Record<string, string> = {
  not_material: "it is labour or another item, not a material in your price book",
  no_single_rate: "no one price in your book gave this price",
  price_differs: "the quoted price isn't your book's price for it",
  no_quantity: "the quote has no quantity for it",
  cost_ambiguous: "more than one cost in your book could have given this price",
};

type Load = { status: "loading" } | { status: "hidden" } | { status: "failed" } | { status: "ready"; view: MaterialCostView };

/**
 * Q130 (DF-5) on the Materials card: once a quote is accepted, the builder adds its price-book materials to the buying
 * list in one press, and sees what they cost the firm. Builder-only: any refusal (crew, another firm, signed out)
 * shows nothing at all, so no cost can show to anyone else.
 */
export function MaterialCosts({ jobId, onSeeded }: { jobId: string; onSeeded: () => void }) {
  const path = `/api/v2-backend/jobs/${encodeURIComponent(jobId)}/materials/costs`;
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A retry after a lost reply sends the same command, so the seed is made once.
  const pending = useRef<string | null>(null);
  // Codex round 4 P2: every answer, a seed's included, is shown only through the newest read, so a seed reply that lands
  // after a read has seen the quote cancelled can't bring its costs back.
  const reread = useRef<() => void>(() => undefined);
  const seededList = useRef(onSeeded);
  seededList.current = onSeeded;
  // The seeded revision the buying list has read; undefined until the first read.
  const seen = useRef<string | null | undefined>(undefined);
  // Codex round 5 P2: once a seed is confirmed, a failed read never says the list is unchanged.
  const [added, setAdded] = useState(false);
  useEffect(() => {
    // Codex round 3 P1: the Work page keeps this card mounted while the quote is accepted, cancelled or accepted again,
    // so it reads again on every job change and tab return. Only the newest read is shown, so a late answer for an
    // older state can't bring back a cancelled quote's costs.
    let current = true, generation = 0;
    seen.current = undefined;
    const read = () => {
      const mine = ++generation;
      const live = () => current && mine === generation;
      fetch(path, { cache: "no-store" }).then(async response => {
        if (!live()) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) { setLoad({ status: "hidden" }); return; }
        if (!response.ok) { setLoad({ status: "failed" }); return; }
        const view = await response.json() as MaterialCostView;
        if (!live()) return;
        // Codex round 4 P2: a seed made in another tab shows here on the next read, and the buying list reads again with it.
        if (listOutOfDate(seen.current, view)) seededList.current();
        seen.current = seededRevision(view);
        setLoad({ status: "ready", view });
      }).catch(() => { if (live()) setLoad({ status: "failed" }); });
    };
    reread.current = read;
    read();
    const stop = onJobRefresh([jobId], read);
    return () => { current = false; stop(); reread.current = () => undefined; };
  }, [path, jobId]);

  async function seed() {
    if (busy) return;
    setBusy(true); setProblem(null);
    pending.current ??= crypto.randomUUID();
    try {
      const response = await fetch(path, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: "v2-material-seed.v1", commandId: pending.current }) });
      const data = await response.json().catch(() => null) as (MaterialCostView & { code?: string }) | null;
      if (!response.ok || !data || !Array.isArray(data.costs)) {
        if (data?.code === "MATERIAL_COST_NO_ACCEPTED_QUOTE") { pending.current = null; setProblem("The quote is no longer accepted. Nothing was added."); }
        else if (data?.code === "MATERIAL_COST_COMMAND_CONFLICT") { pending.current = null; setProblem("The accepted quote changed. Reload Materials, then try again."); }
        else setProblem("Could not confirm the materials were added. Try again: nothing is added twice.");
        return;
      }
      pending.current = null;
      setAdded(true);
      // The buying list reads now, whatever happens to the costs read; the authoritative read then shows the seed.
      seen.current = seededRevision(data);
      seededList.current();
      reread.current();
    } catch {
      setProblem("Could not confirm the materials were added. Try again: nothing is added twice.");
    } finally { setBusy(false); }
  }

  if (load.status === "loading" || load.status === "hidden") return null;
  if (load.status === "failed") return <MaterialCostsFailed added={added} onRetry={() => reread.current()}/>;
  return <MaterialCostsPanel view={load.view} busy={busy} problem={problem} onSeed={() => void seed()}/>;
}

/** A failed read: after a confirmed seed it says the materials were added, and it can always read again. */
export function MaterialCostsFailed({ added, onRetry }: { added: boolean; onRetry: () => void }) {
  return <div className="card-body" role="status"><Note tone="warning">
    {added ? "The materials were added, but their costs could not load." : "Material costs could not load. Your materials list is unchanged."}
    <div><button type="button" className="btn small" onClick={onRetry}>Try again</button></div></Note></div>;
}

/** The accepted revision whose materials are on the buying list, or null when none are. */
export function seededRevision(view: MaterialCostView): string | null {
  return view.seeded ? view.acceptedQuoteRevisionId : null;
}

/**
 * Whether a read shows a seed the buying list hasn't read yet. The list reads itself on first load, so the first read
 * (nothing seen before) never asks again.
 */
export function listOutOfDate(seen: string | null | undefined, view: MaterialCostView): boolean {
  const now = seededRevision(view);
  return seen !== undefined && now !== null && now !== seen;
}

/** What the panel shows for one read; nothing before a quote is accepted. */
export function MaterialCostsPanel({ view, busy, problem, onSeed }: { view: MaterialCostView; busy: boolean; problem: string | null;
  onSeed: () => void }) {
  if (!view.acceptedQuoteRevisionId) return null;
  return <section className="card-body form" aria-label="Materials from the accepted quote">
    <h3>From the accepted quote</h3>
    {!view.seeded ? <>
      <p>Add the materials priced from your price book on the accepted quote to this buying list, with what they cost you.</p>
      <div className="form-actions"><button type="button" className="btn primary" disabled={busy} onClick={onSeed}>
        {busy ? "Adding…" : "Add materials from the accepted quote"}</button></div>
    </> : <>
      <p>What these materials cost you, from your price book when the quote was made. Only you see this.</p>
      {view.costs.length ? <ul>{view.costs.map(cost => <li key={cost.quoteLineId}>
        {cost.name} · {cost.quantity}{cost.unit ? ` ${cost.unit}` : ""} at {pounds(cost.costPerUnit.pence)} = {pounds(cost.cost.pence)}
        {/* Codex round 5 P1: a line not added because its item already had materials is said, never silently missing. */}
        {cost.seededLineKey === null && <> · <em>not added to your buying list, because {cost.description} already had materials on it.
          Check the list includes {cost.name}.</em></>}
      </li>)}</ul> : view.unknown.every(line => line.reason === "not_material")
        ? <p>No line on the accepted quote came from a material in your price book.</p>
        : <p>No material's cost could be told from your price book.</p>}
      {/* Codex round 3 P2: a total is only a total when every material's cost is known (labour lines don't count);
        otherwise it says what it is. */}
      {view.unknown.every(line => line.reason === "not_material") ? <p><strong>Total cost: {pounds(view.totalCost.pence)}</strong> (ex-VAT)</p>
        : view.costs.length === 0 ? <p><strong>Total cost: unknown</strong></p>
        : <p><strong>Known costs so far: {pounds(view.totalCost.pence)}</strong> (ex-VAT, not counting the lines below)</p>}
      {view.unknown.length > 0 && <Note tone="warning">Not counted, because the cost can't be told:
        <ul>{view.unknown.map(line => <li key={line.quoteLineId}>{line.description}: {reasons[line.reason] ?? "cost unknown"}</li>)}</ul></Note>}
    </>}
    {problem && <p role="alert">{problem}</p>}
  </section>;
}
