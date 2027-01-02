"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PriceBookTrade, PricedLine } from "@jobguard/core";
import { Card, Head, Note, Screen, Shell, Tag } from "../designed-ui";
import { PRICE_BOOK_MAX_PENCE } from "@jobguard/core";
import { attemptFor, blankDraft, commandFor, draftOf, explain, fitRule, kindLabel, loadProblemText, priceText, problems, problemText, reconcile, saveProblemText,
  percentText, toPence, trades, unconfirmed, type Attempt, type Draft, type Rate } from "./prices-form";
import { ImportPrices, importProblemText, type importCommand } from "./prices-import";
import { pilotModeNow } from "../../ui/pilot-mode";
import { FirmDefaultsPanel, type DefaultsLookup } from "./firm-defaults";

const tap = { minWidth: 44, minHeight: 44 } as const;
const API = "/api/v2-backend/price-book";
class PriceRequestError extends Error { constructor(readonly code: string | undefined) { super(code ?? "UNAVAILABLE"); } }

type Book = { rates: Rate[]; session: string; canEdit: boolean };
/** Why the screen cleared itself: another account's session, or no session at all. */
type Stale = "switched" | "signed_out";
/** A code that means this tab no longer holds the session its prices belong to. */
function lostSession(code: string | undefined): Stale | null {
  return code === "PRICE_BOOK_SESSION_CHANGED" ? "switched" : code === "UNAUTHENTICATED" ? "signed_out" : null;
}
const SESSION_HEADER = "x-price-book-session";

/** A body that cannot be read, even after a 200, is no answer at all: the caller treats it as unknown, never as empty. */
export async function call<T>(path: string, body?: unknown, session?: string, timeoutMs?: number): Promise<T> {
  let response: Response;
  // H1 PB-02: past the deadline the request is aborted and its outcome is unknown, so the screen leaves "Saving…".
  const deadline = timeoutMs ? new AbortController() : null;
  const timer = deadline ? setTimeout(() => deadline.abort(), timeoutMs) : null;
  // The deadline covers reading the body too (#1608 Codex re-check): it is cleared only once the answer is fully read.
  try {
    try {
      response = await fetch(path, { cache: "no-store", ...(deadline ? { signal: deadline.signal } : {}), ...(body === undefined ? {} : {
        method: "POST", headers: { "content-type": "application/json", ...(session ? { [SESSION_HEADER]: session } : {}) }, body: JSON.stringify(body) }) });
    } catch { throw new PriceRequestError(undefined); }
    // A 401 means signed out whatever its body says, so it is decided before the body is read.
    if (response.status === 401) throw new PriceRequestError("UNAUTHENTICATED");
    let data: unknown;
    try { data = await response.json(); } catch { throw new PriceRequestError(undefined); }
    if (!response.ok) throw new PriceRequestError((data as { code?: string } | null)?.code);
    if (data === null || typeof data !== "object") throw new PriceRequestError(undefined);
    return data as T;
  } finally { if (timer) clearTimeout(timer); }
}
/** H1 PB-02: the session check's small answer (no rates). */
export function isSession(data: unknown): data is Pick<Book, "session" | "canEdit"> {
  const answer = data as Partial<Book> | null;
  return !!answer && typeof answer.session === "string" && typeof answer.canEdit === "boolean";
}
function isBook(data: unknown): data is Book {
  const book = data as Partial<Book> | null;
  return !!book && Array.isArray(book.rates) && typeof book.session === "string" && typeof book.canEdit === "boolean";
}

function Action({ children, onClick, primary = false, disabled = false, label }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean; label?: string }) {
  return <button type="button" className={primary ? "btn primary" : "btn"} style={tap} onClick={onClick} disabled={disabled} aria-label={label}>{children}</button>;
}
function Status({ children }: { children: ReactNode }) { return <div role="status"><Note>{children}</Note></div>; }
function Alert({ children }: { children: ReactNode }) { return <div role="alert"><Note tone="warning">{children}</Note></div>; }

function RateForm({ draft, setDraft, busy, failed, onKeep, onCancel, conflict, newMarkup = "0" }: { draft: Draft; setDraft: (d: Draft) => void; busy: boolean; failed: string; onKeep: () => void; onCancel: () => void; conflict?: ReactNode; newMarkup?: string | null }) {
  const [tried, setTried] = useState(false);
  const issues = problems(draft);
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  // Q147: a new material picked before the firm's default markup answered takes it when it arrives, unless the builder
  // has typed a markup of their own.
  const typedMarkup = useRef(false);
  useEffect(() => {
    if (newMarkup !== null && !draft.rateId && draft.kind === "material" && draft.markup === "0" && !typedMarkup.current && newMarkup !== "0") {
      setDraft({ ...draft, markup: newMarkup });
    }
  }, [newMarkup]); // eslint-disable-line react-hooks/exhaustive-deps
  return <Card title={draft.rateId ? `Change “${draft.name || "this price"}”` : "Add a price"} sub={draft.rateId ? "Quotes already sent do not change." : "Try it in the checker once it is saved."}>
    <form className="card-body form" data-testid="rate-form" onSubmit={event => { event.preventDefault(); setTried(true); if (!issues.length) onKeep(); }}>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}><legend>What kind of price</legend>
          {(["item", "labour", "material"] as const).map(kind => <label key={kind} style={{ ...tap, display: "flex", flexDirection: "row", alignItems: "center", gap: 10, textAlign: "left" }}>
            <input type="radio" name="kind" style={{ width: 24, height: 24, flex: "0 0 24px", margin: 0 }} checked={draft.kind === kind}
              onChange={() => set({ kind, unit: kind === "labour" ? "day" : ["day", "hour"].includes(draft.unit) ? "each" : draft.unit, // Q147: a new price that becomes a material starts at the firm's default markup; a saved one keeps its own.
              markup: kind === "material" ? (!draft.rateId && draft.markup === "0" ? newMarkup ?? "0" : draft.markup) : "0" })}/>
            <span><strong>{kindLabel[kind]}</strong><small>{kind === "item" ? " · a fitted price per unit" : kind === "labour" ? " · a day or hour rate for a trade" : " · your cost plus a markup"}</small></span></label>)}
        </fieldset>
        <label>Trade<select style={tap} value={draft.trade} onChange={e => set({ trade: e.target.value as PriceBookTrade })}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
        <label>Name<input style={tap} value={draft.name} maxLength={100} placeholder="Double socket" onChange={e => set({ name: e.target.value })}/></label>
        <p className="helper">{fitRule(draft.kind)}</p>
        {draft.kind === "labour"
          ? <label>Priced by<select style={tap} value={draft.unit} onChange={e => set({ unit: e.target.value })}><option value="day">Day</option><option value="hour">Hour</option></select></label>
          : <label>Priced by<input style={tap} value={draft.unit} maxLength={40} placeholder="each, m2, m, bag" onChange={e => set({ unit: e.target.value })}/></label>}
        <label>{draft.kind === "material" ? "Your cost (£)" : "Price (£)"}<input style={tap} inputMode="decimal" value={draft.price} onChange={e => set({ price: e.target.value })}/></label>
        {draft.kind === "material" && <label>Markup (%)<input style={tap} inputMode="decimal" value={draft.markup} onChange={e => { typedMarkup.current = true; set({ markup: e.target.value }); }}/></label>}
        {draft.kind === "material" && !draft.rateId && newMarkup === null && <Note tone="warning">Your default markup hasn&apos;t loaded, so this new material doesn&apos;t start from it. Check the markup before you keep it.</Note>}
        <p className="helper">Net, before VAT.</p>
        {tried && issues.length > 0 && <Alert>{issues.map(i => <p key={i}>{i}</p>)}</Alert>}
        {failed && <Alert>{failed}</Alert>}
        {conflict}
        <div className="form-actions" style={{ flexWrap: "wrap" }}>
          <button type="submit" className="btn primary" style={tap} disabled={!!conflict}>{busy ? "Saving…" : draft.rateId ? "Keep the change" : "Add this price"}</button>
          <Action onClick={onCancel}>Cancel</Action>
        </div>
      </fieldset>
    </form>
  </Card>;
}

/** `book` changes whenever the list of prices is reloaded: an answer from the old book is cleared, never shown. */
function CheckLine({ book, session, onStale }: { book: number; session: string | null; onStale: (why: Stale) => void }) {
  const [description, setDescription] = useState(""), [trade, setTrade] = useState<PriceBookTrade>("Electrics"), [unit, setUnit] = useState("each");
  const [said, setSaid] = useState(""), [quantity, setQuantity] = useState("");
  const [result, setResult] = useState<PricedLine | null>(null), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const invalidate = useCallback(() => { asked.current += 1; setResult(null); setProblem(""); setBusy(false); }, []);
  useEffect(() => { invalidate(); }, [book, invalidate]);
  const edit = (set: (value: string) => void) => (value: string) => { set(value); invalidate(); };
  async function check() {
    const mine = ++asked.current;
    setResult(null); setProblem("");
    if (!description.trim()) { setProblem("Type a quote line to check, such as “Fit double sockets”."); return; }
    const saidPence = said.trim() ? toPence(said) : null;
    if (said.trim() && (saidPence === null || saidPence > PRICE_BOOK_MAX_PENCE)) { setProblem("Type the price you said in pounds and pence, such as 75 or 75.50, or leave it empty."); return; }
    if (!session) { setProblem("Your prices are still loading. Try again in a moment."); return; }
    setBusy(true);
    try {
      const { lines } = await call<{ lines: PricedLine[] }>(`${API}/price`, { version: "price-book-check.v1",
        lines: [{ description: description.trim(), unit: unit.trim() || null, trade, unitPricePence: saidPence, quantity: quantity.trim() || null }] }, session);
      if (mine === asked.current) setResult(lines[0] ?? null);
    } catch (error) {
      const code = (error as PriceRequestError).code;
      const lost = lostSession(code);
      if (lost) { onStale(lost); return; }
      if (mine === asked.current) setProblem(problemText(code));
    }
    finally { if (mine === asked.current) setBusy(false); }
  }
  const shown = result && explain(result);
  return <Card title="Preview: how your prices will fill in a quote" sub="Try a line. Checking saves nothing. Your saved prices fill a quote when someone chooses “Fill prices from your price book”.">
    <div className="card-body form" data-testid="check-line">
      <ol><li>A price you said aloud or typed always wins.</li><li>Otherwise one of your prices may fit, with the same trade and unit. {fitRule("item")} {fitRule("material")} {fitRule("labour")}</li><li>For a fitted price or a material, anything more, such as a room, a size, other work or a second item (“sockets and switches”), and the line stays “needs a price” for you to fill in. So does a line two prices fit equally. Complete Works never guesses.</li><li>Prices are for one unit: the quote multiplies by the number on the line.</li></ol>
      <label>Quote line<input style={tap} value={description} maxLength={500} placeholder="Fit double sockets" onChange={e => edit(setDescription)(e.target.value)}/></label>
      <label>Quantity on the quote line (optional)<input style={tap} inputMode="decimal" value={quantity} maxLength={40} placeholder="Leave empty if the line has none" onChange={e => edit(setQuantity)(e.target.value)}/></label>
      <label>Trade<select style={tap} value={trade} onChange={e => edit(v => setTrade(v as PriceBookTrade))(e.target.value)}>{trades.map(t => <option key={t}>{t}</option>)}</select></label>
      <label>Priced by<input style={tap} value={unit} maxLength={40} onChange={e => edit(setUnit)(e.target.value)}/></label>
      <label>Price you said for one unit (£, optional)<input style={tap} inputMode="decimal" value={said} placeholder="Leave empty to use your prices" onChange={e => edit(setSaid)(e.target.value)}/></label>
      <Action onClick={() => void check()} disabled={busy}>{busy ? "Checking…" : "Check this line"}</Action>
      {problem && <Alert>{problem}</Alert>}
      {shown && <div role="status" data-testid="check-result"><Tag tone={shown[0]}>{shown[1]}</Tag><p>{shown[2]}</p></div>}
    </div>
  </Card>;
}

/** What another editor saved while this form was open: the rate as it now stands, or null when it was taken out. */
type Conflict = { latest: Rate | null };

/**
 * Everything on this screen belongs to the session that first loaded it. A reload answered for another session (an
 * account switch in another tab) is never shown and never saved into: the screen goes stale and asks for a reload.
 */
function Prices({ bind, onBookChanged, onStale, refresh, newMarkup = "0" }: { bind: string; onBookChanged: () => void; onStale: (why: Stale) => void; refresh: number; newMarkup?: string | null }) {
  const [book, setBook] = useState<Book | null>(null), [loadFailed, setLoadFailed] = useState("");
  const [search, setSearch] = useState(""), [draft, setDraft] = useState<Draft | null>(null), [retiring, setRetiring] = useState<{ rateId: string; revision: number } | null>(null);
  const [done, setDone] = useState(""), [failed, setFailed] = useState(""), [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  // Bound before this mounts: the page confirms the session first, so nothing here ever starts unbound.
  const bound = useRef<string>(bind);
  // Only the latest load applies: an older snapshot answered late never replaces a newer one or its error.
  const loads = useRef(0);
  const load = useCallback(async (): Promise<Book | null> => {
    const mine = ++loads.current;
    setLoadFailed("");
    // The checker's answers may be out of date from here on, whether or not this load succeeds.
    onBookChanged();
    try {
      const next = await call<unknown>(API, undefined, undefined, SAVE_TIMEOUT_MS);
      if (!isBook(next)) throw new PriceRequestError(undefined);
      if (next.session !== bound.current) { onStale("switched"); return null; }
      if (mine !== loads.current) return null;
      bound.current = next.session;
      setBook(next);
      return next;
    } catch (error) {
      const code = (error as PriceRequestError).code, lost = lostSession(code);
      if (lost) { onStale(lost); return null; }
      if (mine !== loads.current) return null;
      setBook(null); setLoadFailed(loadProblemText(code)); return null;
    }
  }, [onBookChanged, onStale]);
  const lastAttempt = useRef<Attempt | null>(null);
  useEffect(() => { void load(); }, [load]);
  // Asked for after the tab came back and its session was confirmed: the list may have changed meanwhile.
  useEffect(() => { if (refresh > 0) void load(); }, [refresh, load]);
  const rates = book?.rates ?? null;
  const term = search.trim().toLowerCase();
  const shown = useMemo(() => (rates ?? []).filter(r => !term || `${r.name} ${r.trade} ${r.unit}`.toLowerCase().includes(term)), [rates, term]);
  const groups = trades.map(trade => [trade, shown.filter(r => r.trade === trade)] as const).filter(([, list]) => list.length > 0);
  const close = () => { setDraft(null); setRetiring(null); setConflict(null); };

  async function send(next: Draft, retired: boolean, message: string) {
    if (!book || !bound.current) return;
    setBusy(true); setFailed(""); setDone("");
    // The same change tried again keeps its ids, so a save whose answer was lost is never added twice.
    const attempt = lastAttempt.current = attemptFor(lastAttempt.current, next, retired, () => crypto.randomUUID());
    try {
      // Always the session the screen first loaded, never whatever a later reload returned.
      await call(API, commandFor(next, attempt.ids, retired), bound.current, SAVE_TIMEOUT_MS);
      lastAttempt.current = null;
      // Saved: the checker's old answers go now, whether or not the list then reloads.
      onBookChanged();
      setDone(message);
      await load();
      close();
    } catch (error) {
      const code = (error as PriceRequestError).code;
      const lost = lostSession(code);
      if (lost) { onStale(lost); return; }
      setFailed(saveProblemText(code));
      if (code === "PRICE_BOOK_VERSION_CONFLICT" && !retired) {
        // Keep the builder's edits; show what was saved instead and let them choose.
        lastAttempt.current = null;
        const reloaded = await load();
        if (reloaded) setConflict({ latest: reloaded.rates.find(rate => rate.rateId === (next.rateId ?? next.newRateId)) ?? null });
      } else if (code === "PRICE_BOOK_VERSION_CONFLICT" || code === "PRICE_BOOK_COMMAND_CONFLICT") {
        lastAttempt.current = null; close(); await load();
      } else if (unconfirmed(code)) {
        // It may have been kept: the checker forgets old answers, and the form follows what the book now holds.
        onBookChanged();
        const reloaded = await load();
        if (reloaded && !retired) setDraft(current => current && reconcile(current, reloaded.rates));
      }
    } finally { setBusy(false); }
  }

  async function addList(command: ReturnType<typeof importCommand>) {
    if (!book || !bound.current) return;
    setBusy(true); setFailed(""); setDone("");
    try {
      const { rates: added } = await call<{ rates: Rate[] }>(`${API}/import`, command, bound.current, SAVE_TIMEOUT_MS);
      onBookChanged();
      setDone(`Added ${added.length} ${added.length === 1 ? "price" : "prices"} from your list. Try a quote line in the checker below.`);
      await load();
      setImporting(false);
    } catch (error) {
      const code = (error as PriceRequestError).code;
      const lost = lostSession(code);
      if (lost) { onStale(lost); return; }
      setFailed(importProblemText(code));
      // Whatever happened, the list is checked again against the book as it is now.
      onBookChanged();
      await load();
    } finally { setBusy(false); }
  }

  if (loadFailed) return <>{done && <Status>{done}</Status>}<Alert>{loadFailed}<p><Action onClick={() => void load()}>Try again</Action></p></Alert></>;
  if (!book || !rates) return <p role="status">Loading your prices…</p>;
  const canEdit = book.canEdit;
  if (importing && canEdit) {
    return <>{done && <Status>{done}</Status>}<ImportPrices rates={rates} busy={busy} failed={failed} onAdd={command => void addList(command)}
      onCancel={() => { setImporting(false); setFailed(""); }}/></>;
  }
  if (draft && canEdit) {
    const conflictNote = conflict && <div role="alert" data-testid="rate-conflict"><Note tone="warning">
      {conflict.latest
        ? <p>Saved by someone else: {conflict.latest.name}, {priceText(conflict.latest)}.</p>
        : <p>Someone else stopped using this price, so your changes cannot be saved to it.</p>}
      <div className="form-actions" style={{ flexWrap: "wrap" }}>
        {conflict.latest && <Action primary onClick={() => { setDraft({ ...draft, rateId: conflict.latest!.rateId, revision: conflict.latest!.revision }); setConflict(null); setFailed(""); }}>Keep my changes</Action>}
        {conflict.latest && <Action onClick={() => { setDraft(draftOf(conflict.latest!)); setConflict(null); setFailed(""); }}>Use the saved price</Action>}
        {!conflict.latest && <Action onClick={() => { close(); setFailed(""); }}>Discard my changes</Action>}
      </div>
    </Note></div>;
    return <RateForm draft={draft} setDraft={setDraft} busy={busy} failed={failed} conflict={conflictNote || undefined} newMarkup={newMarkup}
      onCancel={() => { close(); setFailed(""); }}
      onKeep={() => void send(draft, false, draft.rateId ? `Changed “${draft.name.trim()}”.` : `Added “${draft.name.trim()}”. Try a quote line in the checker below.`)}/>;
  }
  return <>
    {done && <Status>{done}</Status>}
    {failed && <Alert>{failed}</Alert>}
    {!canEdit && <div data-testid="read-only"><Note>You are looking at the made-up practice firm’s prices. To add and change your own, <a href="/sign-in">sign in to your company</a>.</Note></div>}
    <div className="form">
      <label>Search your prices<input type="search" style={tap} value={search} placeholder="socket, tiling, day" onChange={e => setSearch(e.target.value)}/></label>
      {canEdit && <Action primary disabled={busy} onClick={() => { setDone(""); setFailed(""); setDraft({ ...blankDraft, newRateId: crypto.randomUUID() }); }}>Add a price</Action>}
      {canEdit && <Action disabled={busy} onClick={() => { setDone(""); setFailed(""); setImporting(true); }}>Add prices from a list</Action>}
    </div>
    {rates.length === 0 && <Card title="No prices yet"><div className="card-body form"><p>{canEdit ? "Add the prices you charge, such as an electrician’s day rate or a fitted socket. Then try a quote line in the checker below to see which price it would get." : "This firm has no prices yet."}</p><p>A line no price fits stays “needs a price”. Nothing is guessed.</p></div></Card>}
    {rates.length > 0 && groups.length === 0 && <Card title={`Nothing matches “${search.trim()}”`}><p className="card-body">Try another word, or clear the search.</p></Card>}
    {groups.map(([trade, list]) => <Card key={trade} title={trade} sub={`${list.length} ${list.length === 1 ? "price" : "prices"}`}>
      {list.map(rate => <article className="card-body" data-testid="rate-row" key={rate.rateId} style={{ borderTop: "1px solid var(--line)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
          <div><h3 style={{ margin: 0 }}>{rate.name}</h3><p style={{ margin: "4px 0" }}><strong>{priceText(rate)}</strong></p><Tag tone={rate.kind === "labour" ? "blue" : rate.kind === "material" ? "amber" : ""}>{kindLabel[rate.kind]}</Tag></div>
          {canEdit && <div className="form-actions" style={{ flexWrap: "wrap" }}>
            <Action label={`Change ${rate.name}`} disabled={busy} onClick={() => { setDone(""); setFailed(""); setDraft(draftOf(rate)); }}>Change</Action>
            <Action label={`Stop using ${rate.name}`} disabled={busy} onClick={() => { setFailed(""); setRetiring({ rateId: rate.rateId, revision: rate.revision }); }}>Stop using</Action>
          </div>}
        </div>
        {canEdit && retiring?.rateId === rate.rateId && <div role="dialog" aria-label={`Stop using ${rate.name}`} className="form" style={{ marginTop: 8 }}>
          <Note tone="warning">The checker will no longer use this price. Quotes already sent do not change.</Note>
          {/* Changed elsewhere since this opened: the builder confirms again against what it is now. */}
          {retiring.revision !== rate.revision && <div role="alert" data-testid="retire-changed"><Note tone="warning">Someone changed this price since you opened this. It is now {priceText(rate)}. Check it, then confirm again.</Note></div>}
          <div className="form-actions" style={{ flexWrap: "wrap" }}>
            {retiring.revision !== rate.revision
              ? <Action primary disabled={busy} onClick={() => setRetiring({ rateId: rate.rateId, revision: rate.revision })}>I have checked it</Action>
              : <Action primary disabled={busy} onClick={() => void send({ ...draftOf(rate), revision: retiring.revision }, true, `Stopped using “${rate.name}”.`)}>Stop using it</Action>}
            <Action onClick={() => setRetiring(null)}>Keep it</Action>
          </div>
        </div>}
      </article>)}
    </Card>)}
  </>;
}

/** Shown instead of the whole page, outside the signed-in shell, so none of the earlier account's panels stay open. */
function StaleNotice({ why }: { why: Stale }) {
  return <main className="form" style={{ padding: 16, maxWidth: 640, margin: "0 auto" }}>
    <h1>Your prices</h1>
    <div role="alert" data-testid="prices-stale"><Note tone="warning">{why === "signed_out"
      ? <><p>You are signed out, so your prices have been cleared from this page.</p><p><a className="btn primary" style={tap} href="/sign-in">Sign in again</a></p></>
      : <><p>You signed in again, perhaps as someone else, in another tab. This page was showing the earlier account’s prices, so they have been cleared.</p>
        <p>Reload, then check the list before saving anything again.</p>
        <p><Action primary onClick={() => window.location.reload()}>Reload your prices</Action></p></>}</Note></div>
  </main>;
}

/** How often an open page re-checks its session without being asked (two windows side by side). */
const QUIET_CHECK_MS = 5_000;
/** H1 PB-02: a list read or save that has not answered in this time counts as unconfirmed, never as hanging "Saving…". */
export const SAVE_TIMEOUT_MS = 20_000;
/** A session check that has not answered in this time counts as failed. */
const CHECK_TIMEOUT_MS = 4_000;
/** The same read as the list, marked so it can be told apart (logs, tests): the route ignores the query. */
const SESSION_CHECK = `${API}?purpose=session`;

/**
 * Coming back to the tab hides the whole page until the session is confirmed again: a sign-out or account switch
 * elsewhere, or no answer at all, never leaves the earlier account's prices or panels on screen. The page stays
 * mounted underneath (hidden), so a confirmed return keeps the builder's open form.
 */
export function DesignedPrices() {
  const [book, setBook] = useState(0), [session, setSession] = useState<string | null>(null), [stale, setStale] = useState<Stale | null>(null);
  const [checking, setChecking] = useState<"pending" | "failed" | null>(null), [refresh, setRefresh] = useState(0);
  const changed = useCallback(() => setBook(n => n + 1), []);
  // Q147: the firm's default markup, as the form types it, for a new material. null until the defaults answer, or when
  // they couldn't be read: the form then says so instead of quietly starting at 0% (Codex #1376 P2).
  const [newMarkup, setNewMarkup] = useState<string | null>(null);
  const defaultsLoaded = useCallback((lookup: DefaultsLookup) => setNewMarkup(lookup === "failed" ? null
    : lookup.defaults ? percentText(lookup.defaults.markupBasisPoints) : "0"), []);
  const goneStale = useCallback((why: Stale) => setStale(why), []);
  const asked = useRef(0), shown = useRef(checking);
  shown.current = checking;
  /**
   * One check, one order: the focus check, Try again and the quiet timer all take the next number, and only the
   * newest answer counts. An older success can never show the prices after a newer check has hidden them.
   * A quiet check shows nothing while it runs; it hides the page when the session has gone or cannot be checked.
   */
  const revalidate = useCallback(async (quiet = false) => {
    // The first check binds the session; later ones (tab back in view) must find the same one.
    if (quiet ? !session : session && document.visibilityState !== "visible") return;
    const mine = ++asked.current;
    if (!quiet) setChecking("pending");
    try {
      const next = await call<unknown>(SESSION_CHECK, undefined, undefined, CHECK_TIMEOUT_MS);
      if (mine !== asked.current) return;
      if (!isSession(next)) { setChecking("failed"); return; }
      if (!session) { setSession(next.session); setChecking(null); return; }
      if (next.session !== session) { setStale("switched"); return; }
      // A quiet success ends a check it overtook (the page says "Checking…"); a page hidden by a failed check stays
      // hidden until Try again, and a page on show just stays as it is.
      if (quiet && shown.current !== "pending") return;
      setChecking(null); setRefresh(n => n + 1);
    } catch (error) {
      if (mine !== asked.current) return;
      const lost = lostSession((error as PriceRequestError).code);
      if (lost) setStale(lost); else setChecking("failed");
    }
  }, [session]);
  // A window beside another can stay in view without ever gaining focus while the other signs out or switches
  // account. A quiet check every few seconds clears it anyway; it shows nothing unless the session has gone.
  useEffect(() => {
    if (!session || stale) return;
    const timer = window.setInterval(() => void revalidate(true), QUIET_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [session, stale, revalidate]);
  useEffect(() => {
    const listen = () => void revalidate();
    window.addEventListener("focus", listen); document.addEventListener("visibilitychange", listen);
    return () => { window.removeEventListener("focus", listen); document.removeEventListener("visibilitychange", listen); };
  }, [revalidate]);
  // While the session is being checked, a native modal (Sent, Settings) would keep the rest of the page inert, Try
  // again included. Close any that is open, and any the shell opens meanwhile (a panel can mount after the check
  // starts); closing one tells the shell to drop it.
  useEffect(() => {
    if (!checking) return;
    const shut = () => document.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach(dialog => dialog.close());
    shut();
    const watch = new MutationObserver(shut);
    watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    return () => watch.disconnect();
  }, [checking]);
  // Bind once on arrival, before any account panel (Sent, recipients, job titles) can load.
  useEffect(() => { void revalidate(); }, []);
  if (stale) return <StaleNotice why={stale}/>;
  const status = checking ?? (session ? null : "pending");
  return <>
    {status && <main className="form" style={{ padding: 16, maxWidth: 640, margin: "0 auto" }} data-testid="prices-checking">
      {status === "pending"
        ? <p role="status">Checking you are still signed in…</p>
        : <div role="alert"><Note tone="warning"><p>Complete Works could not check that you are still signed in, so your prices are hidden for now.</p>
            <p><Action primary onClick={() => void revalidate()}>Try again</Action></p></Note></div>}
    </main>}
    {session && <div hidden={!!checking} style={checking ? { display: "none" } : undefined} aria-hidden={checking ? true : undefined} data-testid="prices-page">
      <Screen title="Your prices" active="more">{workspace => <Shell workspace={workspace} title="Your prices" subtitle="Your rates, and a preview of how they will fill in quote lines you did not price aloud." active="more">
        <div className="form" style={{ overflowWrap: "anywhere" }}>
          <Head kicker="More › Your prices" title="Your prices" text={pilotModeNow() ? "Your own prices. Changing them sends nothing to anyone." : "Practice workspace: made-up firm, nothing is sent or charged."}/>
          <div className="form" data-testid="prices-content">
            <Prices bind={session} onBookChanged={changed} onStale={goneStale} refresh={refresh} newMarkup={newMarkup}/><CheckLine book={book} session={session} onStale={goneStale}/>
            <FirmDefaultsPanel bind={session} onDefaults={defaultsLoaded} onStale={goneStale}/>
          </div>
        </div>
      </Shell>}</Screen>
    </div>}
  </>;
}
