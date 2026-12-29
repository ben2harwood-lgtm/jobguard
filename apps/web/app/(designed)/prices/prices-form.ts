import { PRICE_BOOK_MAX_MARKUP_BASIS_POINTS, PRICE_BOOK_MAX_PENCE, PRICE_BOOK_TRADES, priceFromBook, sellPencePerUnit,
  type PriceBookKind, type PriceBookTrade, type PricedLine } from "@jobguard/core";

/** One current rate as GET /api/v2-backend/price-book returns it. */
export type Rate = { rateId: string; revision: number; kind: PriceBookKind; name: string; trade: PriceBookTrade; unit: string;
  pencePerUnit: number; markupBasisPoints: number; retired: boolean; recordedAt: string };
/** `rateId` is set when changing a saved rate. A new rate keeps one `newRateId` for the life of its form, so a save
 * whose answer was lost and a correction typed after it both name the same rate and can never add a second one. */
export type Draft = { rateId: string | null; newRateId: string | null; revision: number; kind: PriceBookKind; trade: PriceBookTrade; name: string;
  unit: string; price: string; markup: string };

export const trades = PRICE_BOOK_TRADES;
export const kindLabel: Record<PriceBookKind, string> = { labour: "Labour", item: "Fitted item", material: "Material" };
export const blankDraft: Draft = { rateId: null, newRateId: null, revision: 0, kind: "item", trade: "Electrics", name: "", unit: "each", price: "", markup: "0" };

const POUNDS = /^£?\s*(\d{1,6})(?:\.(\d{1,2}))?$/u;
/** "65", "65.5", "£65.50" to whole pence; null when it is not a plain amount. Never rounds. */
export function toPence(text: string): number | null {
  const match = POUNDS.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

const PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?$/u;
/** "20", "12.5", "12.25" to whole basis points; null when it is not a plain percentage. Never rounds. */
export function toBasisPoints(text: string): number | null {
  const match = PERCENT.exec(text.trim().replace(/%$/u, "").trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}
/** 1250 to "12.5", 2000 to "20": the exact percentage, with no trailing zeros. */
export function percentText(basisPoints: number): string {
  const whole = Math.trunc(basisPoints / 100), part = String(basisPoints % 100).padStart(2, "0").replace(/0+$/u, "");
  return part ? `${whole}.${part}` : String(whole);
}

/** The names the price book reads as a day or an hour (packages/core UNIT_ALIASES); the form offers only the two. */
const LABOUR_UNITS: Readonly<Record<string, "day" | "hour">> = { day: "day", days: "day", hour: "hour", hours: "hour", hr: "hour", hrs: "hour" };

export const NAME_CANNOT_MATCH = "No quote line could get a price with this name. Use one item’s plain name, such as “Self levelling compound”: no punctuation, and no “and” between two things.";
function nameCanMatch(draft: Draft): boolean {
  const unit = draft.unit.trim() || "each";
  const rate = { rateId: "00000000-0000-4000-8000-000000000000", revision: 1, name: draft.name.trim(), trade: draft.trade,
    kind: draft.kind, unit, pencePerUnit: 1, markupBasisPoints: 0 };
  try {
    return priceFromBook([{ description: rate.name, unit, trade: draft.trade, unitPricePence: null }], [rate])[0]?.source === "price_book";
  } catch { return true; } // a rate the schema refuses is reported by the checks above and below, not as a name problem
}

/** The checks price-book-rate.v1 makes, in plain words, before anything is sent. */
export function problems(draft: Draft): string[] {
  const out: string[] = [];
  if (!draft.name.trim()) out.push("Give the price a name, such as “Double socket”.");
  else if (draft.name.trim().length > 100) out.push("Keep the name to 100 characters.");
  // Asked of the matcher itself: an item or material whose own name, as a quote line, would not get it can never be used.
  else if (draft.kind !== "labour" && !nameCanMatch(draft)) out.push(NAME_CANNOT_MATCH);
  const unit = draft.unit.trim().toLowerCase();
  if (!unit) out.push("Say what it is priced by, such as each, m2 or day.");
  else if (unit.length > 40) out.push("Keep “priced by” to 40 characters.");
  if (draft.kind === "labour" && !["day", "hour"].includes(unit)) out.push("Labour is priced by the day or the hour.");
  const pence = toPence(draft.price);
  if (pence === null) out.push("Type the price in pounds and pence, such as 65 or 65.50.");
  else if (pence < 1) out.push("A price must be more than £0.00.");
  else if (pence > PRICE_BOOK_MAX_PENCE) out.push("A price can be at most £100,000 a unit.");
  const markup = toBasisPoints(draft.markup);
  if (draft.kind === "material" && (markup === null || markup > PRICE_BOOK_MAX_MARKUP_BASIS_POINTS)) {
    out.push("Markup is a percentage from 0 to 500, such as 20 or 12.5.");
  }
  return out;
}

/** The strict price-book-rate.v1 command for a new rate, a change, or taking a rate out. */
export function commandFor(draft: Draft, ids: { commandId: string; rateId: string }, retired = false) {
  return {
    version: "price-book-rate.v1" as const, commandId: ids.commandId, rateId: draft.rateId ?? draft.newRateId ?? ids.rateId,
    expectedRevision: draft.rateId ? draft.revision : 0, kind: draft.kind, name: draft.name.trim(), trade: draft.trade,
    unit: draft.unit.trim().toLowerCase(), pencePerUnit: toPence(draft.price)!,
    markupBasisPoints: draft.kind === "material" ? toBasisPoints(draft.markup)! : 0, retired,
  };
}

/** A saved rate as the form shows it. A labour "hrs" or "days" opens as the hour or day the price book already reads it as. */
export function draftOf(rate: Rate): Draft {
  const unit = rate.kind === "labour" ? LABOUR_UNITS[rate.unit.trim().toLowerCase()] ?? rate.unit : rate.unit;
  return { rateId: rate.rateId, newRateId: null, revision: rate.revision, kind: rate.kind, trade: rate.trade, name: rate.name, unit,
    price: (rate.pencePerUnit / 100).toFixed(2), markup: percentText(rate.markupBasisPoints) };
}

export type Ids = { commandId: string; rateId: string };
export type Attempt = { key: string; ids: Ids };
/**
 * The ids for saving this draft. Trying the same change again reuses the last attempt's ids, so a save whose answer was
 * lost is replayed by the price book instead of adding the rate twice; a different change gets new ids.
 */
export function attemptFor(last: Attempt | null, draft: Draft, retired: boolean, newId: () => string): Attempt {
  const key = JSON.stringify(commandFor(draft, { commandId: "", rateId: "" }, retired));
  return last?.key === key ? last : { key, ids: { commandId: newId(), rateId: newId() } };
}

/** True when the draft's rate fields match the stored rate, using the same exact parsing `commandFor` sends. */
export function sameRateFields(draft: Draft, rate: Rate): boolean {
  const pence = toPence(draft.price);
  const markup = draft.kind === "material" ? toBasisPoints(draft.markup) : 0;
  return draft.kind === rate.kind
    && draft.trade === rate.trade
    && draft.name.trim() === rate.name.trim()
    && draft.unit.trim().toLowerCase() === rate.unit.trim().toLowerCase()
    && pence !== null && pence === rate.pencePerUnit
    && markup !== null && markup === rate.markupBasisPoints;
}

/**
 * After a save whose answer was lost, the reloaded book says whether the new rate was kept.
 * - If it is still at revision 1 with the exact fields this form holds, keep the form at revision 0 so retrying
 *   unchanged replays the original command id instead of writing a duplicate revision 2 and audit entry.
 * - If the builder changed a field after the lost add, or someone else already moved it past revision 1, bind the
 *   form to revision 1 so a correction updates revision 1 -> 2 and an advanced revision becomes a conflict.
 */
export function reconcile(draft: Draft, rates: readonly Rate[]): Draft {
  if (draft.rateId || !draft.newRateId) return draft;
  const kept = rates.find(rate => rate.rateId === draft.newRateId);
  if (!kept) return draft;
  if (kept.revision === 1 && sameRateFields(draft, kept)) return draft;
  // Bound to revision 1, the one this add made, never to whatever the list now holds: if someone else has changed the
  // rate since, the next save is refused as a version conflict and the builder compares the two instead.
  return { ...draft, rateId: kept.rateId, revision: 1 };
}

/**
 * After a save whose answer was lost, checks whether the reloaded book already moved ahead of what this form sent
 * (another editor saved a newer revision, saved different values, or stopped using the rate). Returns the conflict
 * target to compare immediately, or null when a plain retry or local reconciliation still applies.
 */
export function unconfirmedConflict(sent: Draft, rates: readonly Rate[]): { latest: Rate | null } | null {
  const id = sent.rateId ?? sent.newRateId;
  if (!id) return null;
  const kept = rates.find(rate => rate.rateId === id) ?? null;
  if (!sent.rateId) {
    if (!kept) return null;
    if (kept.revision === 1 && sameRateFields(sent, kept)) return null;
    return { latest: kept };
  }
  if (!kept) return { latest: null };
  if (kept.revision === sent.revision) return null;
  if (kept.revision === sent.revision + 1 && sameRateFields(sent, kept)) return null;
  return { latest: kept };
}

export type ConflictField = { label: string; saved: string; yours: string };

/** Every field where the builder's open form differs from the rate someone else saved, for side-by-side comparison. */
export function conflictFields(draft: Draft, saved: Rate): ConflictField[] {
  const fields: ConflictField[] = [];
  if (draft.kind !== saved.kind) fields.push({ label: "Kind", saved: kindLabel[saved.kind], yours: kindLabel[draft.kind] });
  if (draft.trade !== saved.trade) fields.push({ label: "Trade", saved: saved.trade, yours: draft.trade });
  const name = draft.name.trim();
  if (name !== saved.name.trim()) fields.push({ label: "Name", saved: saved.name, yours: name || "—" });
  const unit = draft.unit.trim().toLowerCase();
  if (unit !== saved.unit.trim().toLowerCase()) fields.push({ label: "Priced by", saved: saved.unit, yours: draft.unit.trim() || "—" });
  const pence = toPence(draft.price);
  if (pence === null || pence !== saved.pencePerUnit) {
    const label = draft.kind === "material" && saved.kind === "material"
      ? "Your cost"
      : draft.kind === "material" || saved.kind === "material" ? "Price / cost" : "Price";
    fields.push({ label, saved: pounds(saved.pencePerUnit), yours: pence !== null ? pounds(pence) : draft.price.trim() || "—" });
  }
  const markup = draft.kind === "material" ? toBasisPoints(draft.markup) : 0;
  if ((draft.kind === "material" || saved.kind === "material") && (markup === null || markup !== saved.markupBasisPoints)) {
    fields.push({
      label: "Markup",
      saved: saved.kind === "material" ? `${percentText(saved.markupBasisPoints)}%` : "None",
      yours: draft.kind === "material" ? (markup !== null ? `${percentText(markup)}%` : draft.markup.trim() || "—") : "None",
    });
  }
  return fields;
}

export function pounds(pence: number): string {
  return `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "£240.00 a day", "£65.00 each", "£18.00 cost + 20% = £21.60 per bag": the sell price is the one quotes use. */
export function priceText(rate: Pick<Rate, "kind" | "unit" | "pencePerUnit" | "markupBasisPoints">): string {
  const per = rate.kind === "labour" ? `a ${rate.unit}` : rate.unit === "each" ? "each" : `per ${rate.unit}`;
  if (rate.kind === "material" && rate.markupBasisPoints > 0) {
    // Only the pricing fields: the calculator's schema is strict, and a listed rate also carries retired and recordedAt.
    const sell = sellPencePerUnit({ rateId: "00000000-0000-4000-8000-000000000000", revision: 1, name: "x", trade: "Other",
      kind: "material", unit: rate.unit, pencePerUnit: rate.pencePerUnit, markupBasisPoints: rate.markupBasisPoints });
    return `${pounds(rate.pencePerUnit)} cost + ${percentText(rate.markupBasisPoints)}% = ${pounds(sell)} ${per}`;
  }
  return `${pounds(rate.pencePerUnit)} ${per}`;
}

const codes: Record<string, string> = {
  PRICE_BOOK_VERSION_CONFLICT: "Someone else saved this price first. Your changes are still here: compare them with the saved price below.",
  PRICE_BOOK_COMMAND_CONFLICT: "This price changed somewhere else. Your prices have been reloaded: check it and try again.",
  PRICE_BOOK_INVALID: "Complete Works could not accept that price. Check each box and try again.",
  FORBIDDEN: "Only someone who can edit this firm’s quotes can change its prices.",
  UNAUTHENTICATED: "You are signed out. Sign in again to see your prices.",
  ORIGIN_FORBIDDEN: "Open Complete Works from its own address to change your prices.",
  PRICE_BOOK_SESSION_CHANGED: "You signed in again, perhaps as someone else, in another tab. Nothing was saved. Reload this page to see the prices for the account you are signed in to now.",
};
export function problemText(code: string | undefined): string {
  return codes[code ?? ""] ?? "Your prices could not be reached. Nothing was changed. Try again in a moment.";
}
/** A failed list load: it changes nothing, so it never says whether a save happened. */
export function loadProblemText(code: string | undefined): string {
  return code === "UNAUTHENTICATED" || code === "FORBIDDEN" ? codes[code]! : "Your prices could not be loaded just now. Try again in a moment.";
}

/** True when a save got no clear answer (no response, or one JobGuard does not name): it may have been kept. */
export function unconfirmed(code: string | undefined): boolean {
  return !Object.hasOwn(codes, code ?? "");
}
/** A save that got no clear answer may still have been kept, so it never says "nothing was changed". */
export function saveProblemText(code: string | undefined): string {
  return unconfirmed(code) ? "Complete Works could not confirm the save. Your prices have been reloaded: check the list. Saving the same thing again will not add it twice." : codes[code!]!;
}

/** When a quote line gets a rate of this kind, in the matcher's own terms (packages/core price-book). */
export function fitRule(kind: Rate["kind"]): string {
  if (kind === "labour") return "A day or hour rate fits a line measured in days or hours (the same unit) that has the rate’s work words in it, even with other words, such as “Plastering the kitchen ceiling” priced by the day for “Plastering day”. It never fits a line that supplies anything.";
  if (kind === "material") return "A material fits a line that is just its name, perhaps with “supply” and a number first, such as “Supply plaster” for “Plaster”. A line that says “fit” does not get it.";
  return "A fitted price fits a line that is just its name, perhaps with “fit”, “install” or “supply and fit” and a number first, such as “Fit six double sockets”.";
}

/** What the checker shows for one priced line: tag tone, tag, and the plain reason. */
export function explain(result: PricedLine): [string, string, string] {
  if (result.source === "price_book") return ["blue", "From your prices", `Priced from your prices: ${result.rate.name}, ${pounds(result.unitPricePence)} a unit.`];
  if (result.source === "said") return ["", "Your price", `You said ${pounds(result.unitPricePence)} a unit, so your said price is used.`];
  return ["amber", "Needs a price", result.reason === "two_rates_fit"
    ? "Needs a price: two of your prices fit this line equally well, so neither is picked. Make one name more specific."
    : result.reason === "several_items"
      ? "Needs a price: this line names more than one item. Split it into one line per item."
      : "Needs a price: none of your prices fits this line. Nothing is guessed."];
}
