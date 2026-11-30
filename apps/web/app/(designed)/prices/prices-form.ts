import { PRICE_BOOK_MAX_MARKUP_BASIS_POINTS, PRICE_BOOK_MAX_PENCE, PRICE_BOOK_TRADES, sellPencePerUnit,
  type PriceBookKind, type PriceBookRate, type PriceBookTrade } from "@jobguard/core";

/** One current rate as GET /api/v2-backend/price-book returns it. */
export type Rate = PriceBookRate & { retired: boolean; recordedAt: string };
export type Draft = { rateId: string | null; revision: number; kind: PriceBookKind; trade: PriceBookTrade; name: string;
  unit: string; price: string; markup: string };

export const trades = PRICE_BOOK_TRADES;
export const kindLabel: Record<PriceBookKind, string> = { labour: "Labour", item: "Fitted item", material: "Material" };
export const blankDraft: Draft = { rateId: null, revision: 0, kind: "item", trade: "Electrics", name: "", unit: "each", price: "", markup: "0" };

const POUNDS = /^£?\s*(\d{1,6})(?:\.(\d{1,2}))?$/u;
/** "65", "65.5", "£65.50" to whole pence; null when it is not a plain amount. Never rounds. */
export function toPence(text: string): number | null {
  const match = POUNDS.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/** The checks price-book-rate.v1 makes, in plain words, before anything is sent. */
export function problems(draft: Draft): string[] {
  const out: string[] = [];
  if (!draft.name.trim()) out.push("Give the price a name, such as “Double socket”.");
  else if (draft.name.trim().length > 100) out.push("Keep the name to 100 characters.");
  const unit = draft.unit.trim().toLowerCase();
  if (!unit) out.push("Say what it is priced by, such as each, m2 or day.");
  else if (unit.length > 40) out.push("Keep “priced by” to 40 characters.");
  if (draft.kind === "labour" && !["day", "hour"].includes(unit)) out.push("Labour is priced by the day or the hour.");
  const pence = toPence(draft.price);
  if (pence === null) out.push("Type the price in pounds and pence, such as 65 or 65.50.");
  else if (pence < 1) out.push("A price must be more than £0.00.");
  else if (pence > PRICE_BOOK_MAX_PENCE) out.push("A price can be at most £100,000 a unit.");
  if (draft.kind === "material" && (!/^\d{1,3}$/u.test(draft.markup.trim()) || Number(draft.markup) * 100 > PRICE_BOOK_MAX_MARKUP_BASIS_POINTS)) {
    out.push("Markup is a whole percentage from 0 to 500.");
  }
  return out;
}

/** The strict price-book-rate.v1 command for a new rate, a change, or taking a rate out. */
export function commandFor(draft: Draft, ids: { commandId: string; rateId: string }, retired = false) {
  return {
    version: "price-book-rate.v1" as const, commandId: ids.commandId, rateId: draft.rateId ?? ids.rateId,
    expectedRevision: draft.rateId ? draft.revision : 0, kind: draft.kind, name: draft.name.trim(), trade: draft.trade,
    unit: draft.unit.trim().toLowerCase(), pencePerUnit: toPence(draft.price)!,
    markupBasisPoints: draft.kind === "material" ? Number(draft.markup) * 100 : 0, retired,
  };
}

export function draftOf(rate: Rate): Draft {
  return { rateId: rate.rateId, revision: rate.revision, kind: rate.kind, trade: rate.trade, name: rate.name, unit: rate.unit,
    price: (rate.pencePerUnit / 100).toFixed(2), markup: String(rate.markupBasisPoints / 100) };
}

export function pounds(pence: number): string {
  return `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "£240.00 a day", "£65.00 each", "£18.00 cost + 20% = £21.60 per bag": the sell price is the one quotes use. */
export function priceText(rate: Pick<Rate, "kind" | "unit" | "pencePerUnit" | "markupBasisPoints"> & Partial<Rate>): string {
  const per = rate.kind === "labour" ? `a ${rate.unit}` : rate.unit === "each" ? "each" : `per ${rate.unit}`;
  if (rate.kind === "material" && rate.markupBasisPoints > 0) {
    const sell = sellPencePerUnit({ rateId: "00000000-0000-4000-8000-000000000000", revision: 1, name: "x", trade: "Other", ...rate } as PriceBookRate);
    return `${pounds(rate.pencePerUnit)} cost + ${rate.markupBasisPoints / 100}% = ${pounds(sell)} ${per}`;
  }
  return `${pounds(rate.pencePerUnit)} ${per}`;
}

const codes: Record<string, string> = {
  PRICE_BOOK_VERSION_CONFLICT: "This price changed somewhere else. Your prices have been reloaded: check it and try again.",
  PRICE_BOOK_COMMAND_CONFLICT: "This price changed somewhere else. Your prices have been reloaded: check it and try again.",
  PRICE_BOOK_INVALID: "JobGuard could not accept that price. Check each box and try again.",
  FORBIDDEN: "Only someone who can edit this firm’s quotes can change its prices.",
  UNAUTHENTICATED: "You are signed out. Sign in again to see your prices.",
  ORIGIN_FORBIDDEN: "Open JobGuard from its own address to change your prices.",
};
export function problemText(code: string | undefined): string {
  return codes[code ?? ""] ?? "Your prices could not be reached. Nothing was changed. Try again in a moment.";
}
