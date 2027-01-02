import { calculateNetLine, MAX_MONEY_PENCE, money, parsePoundsToPence, parseQuantity, statesPrice } from "@jobguard/core";

// V2-SQ2: review-row prices and the running total, in integer pence. The quote
// editor stays the place a rate is confirmed; these are draft figures only.
type Priced = { quantity: string | null; unitPricePence: number | null; disposition: string };

/** Quantity × unit price, rounded once with the quote's own line rule; null when either is unknown. */
export function lineTotalPence(line: Pick<Priced, "quantity" | "unitPricePence">): number | null {
  if (line.unitPricePence === null || line.quantity === null) return null;
  try {
    const quantity = parseQuantity(line.quantity);
    if (quantity.scaled <= 0n) return null;
    return calculateNetLine(quantity, money(line.unitPricePence)).pence;
  } catch { return null; }
}

/** A combined row keeps the known sum, or stays blank when any chosen row has no line total. */
export function combinedPrice(lines: readonly Pick<Priced, "quantity" | "unitPricePence">[]): { unitPricePence: number | null; unpriced: number } {
  const totals = lines.map(lineTotalPence);
  const unpriced = totals.filter(total => total === null).length;
  const sum = totals.reduce<number>((all, total) => all + (total ?? 0), 0);
  return { unitPricePence: unpriced || sum > MAX_MONEY_PENCE ? null : sum, unpriced };
}

/** Rows that still count: not dismissed, and not replaced by a split or a combine. */
export function countsTowardTotal(line: Pick<Priced, "disposition">): boolean {
  return line.disposition === "accepted" || line.disposition === "proposed";
}

/** The rows a combine may take: two or more, every one still proposed or accepted. A dismissed, split-away or
 * merged-away row is refused, so no row's money is counted twice (for example a split parent and its parts). */
export function mergeableRows<T extends { id: string; disposition: string }>(lines: readonly T[], selectedIds: readonly string[]): T[] | null {
  const chosen = lines.filter(line => selectedIds.includes(line.id));
  return chosen.length >= 2 && chosen.every(countsTowardTotal) ? chosen : null;
}

export function runningTotal(lines: readonly Priced[]) {
  const counted = lines.filter(countsTowardTotal), totals = counted.map(lineTotalPence);
  const unpriced = totals.filter(total => total === null).length;
  return { pence: totals.reduce<number>((all, total) => all + (total ?? 0), 0), counted: counted.length, unpriced, complete: counted.length > 0 && unpriced === 0 };
}

export function pounds(pence: number): string {
  const whole = Math.floor(pence / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return `£${whole}.${String(pence % 100).padStart(2, "0")}`;
}

/** The typed price box: blank is "no price", anything else must be a plain pounds amount. */
export function priceFromText(text: string): { pence: number | null; error: string | null } {
  const trimmed = text.trim();
  if (!trimmed) return { pence: null, error: null };
  const typed = trimmed.replace(/^£\s*/u, "");
  // A lone "£" is not "no price": it would silently clear a saved price.
  if (!typed) return { pence: null, error: "Type an amount after the £, or clear the box to leave the price open." };
  // Commas only as thousands groups ("1,250.50"); "12,50" is refused, never read as £1,250.
  if (typed.includes(",") && !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(typed)) return { pence: null, error: "Use commas only between thousands, for example 1,250.50." };
  const value = typed.replaceAll(",", "");
  try { return { pence: parsePoundsToPence(value), error: null }; }
  catch (error) { return { pence: null, error: (error as Error).message }; }
}

export function totalLabel(total: ReturnType<typeof runningTotal>): string {
  if (total.complete) return `Total so far ${pounds(total.pence)} · complete`;
  return `Total so far ${pounds(total.pence)} · incomplete: ${total.unpriced} ${total.unpriced === 1 ? "row needs" : "rows need"} a price`;
}

export function combineLabel(count: number, price: ReturnType<typeof combinedPrice>): string {
  return price.unitPricePence === null
    ? price.unpriced ? `Combined from ${count} rows · ${price.unpriced} had no price, so this needs a price` : `Combined from ${count} rows · the sum is too large, so this needs a price`
    : `Combined from ${count} rows · ${pounds(price.unitPricePence)}`;
}

export function splitBeforeLabel(parentTotal: number | null, quantity: string | null = null, unit: string | null = null): string {
  const before = parentTotal === null ? "Before the split: this row had no price" : `Before the split: ${pounds(parentTotal)} for the whole row`;
  const share = splitChildQuantity(quantity, unit) === null ? ` · ${[quantity!.trim(), unit?.trim()].filter(Boolean).join(" ")} to share between the parts` : "";
  return before + share;
}
/** Second desktop review P2-7: a split part never inherits a measured quantity, or six doors split in two are quoted as twelve.
 * One item stays one item each; anything else is left for the builder to share out before the parts can be accepted.
 * QD-05 (#1132 review #8): one measured unit (1 day, 1 m²) is shared out too, or a day split into morning and afternoon
 * is quoted as two days. */
export function splitChildQuantity(quantity: string | null, unit: string | null = null): string | null {
  const measured = unit !== null && unit.trim() !== "" && unit.trim() !== "item";
  return quantity === null || (quantity.trim() === "1" && !measured) ? "1" : null;
}

const wholeJobQuestion = /^You said “(.+)”\. Add a price to each line, or put it on one line\.$/u;
/** The parser keeps a whole-job figure as a question; it is shown beside the total and never spread. */
export function wholeJobWords(questions: readonly { question: string }[]): string | null {
  for (const { question } of questions) { const match = wholeJobQuestion.exec(question); if (match) return match[1]!; }
  return null;
}
export function wholeJobLabel(words: string, total: ReturnType<typeof runningTotal>): [string, string] {
  return [`You said “${words}”. It isn't added to any row.`, `Rows add up to ${pounds(total.pence)}${total.complete ? "" : " so far"}`];
}

/** The note on a row made by Split or Combine, worked out from its saved parents so it survives a reload. */
export function originNote<L extends Priced & { scopeItemId: string; parentScopeItemIds: string[] }>(line: L, lines: readonly L[]): string | null {
  if (!line.parentScopeItemIds.length) return null;
  const parents = lines.filter(other => line.parentScopeItemIds.includes(other.scopeItemId));
  if (parents.length === 1 && parents[0]!.disposition === "split") return splitBeforeLabel(lineTotalPence(parents[0]!), parents[0]!.quantity, (parents[0] as L & { unit?: string | null }).unit ?? null);
  const room = (line as L & { room?: string; description?: string }).room;
  // A one-price room row says what the rows came to beside the room price, never "Combined from N rows · £sum".
  if (parents.length > 1 && parents.every(parent => parent.disposition === "merged") && room !== undefined
    && (line as L & { description?: string }).description === onePriceDescription(room, parents.map(parent => ({ description: (parent as L & { description?: string }).description ?? "", quantity: parent.quantity, unit: (parent as L & { unit?: string | null }).unit ?? null })))
    && line.unitPricePence !== null)
    return onePriceNote(combinedPrice(parents), line.unitPricePence);
  if (parents.length > 1 && parents.every(parent => parent.disposition === "merged")) return combineLabel(parents.length, combinedPrice(parents));
  return null;
}

// V2-SQ-D: rooms on the review. Only `room` and `category` are stored; room order is derived from row order.
export const WHOLE_JOB = "Whole job";
type RoomRow = Priced & { id: string; scopeItemId: string; room: string; description: string; parentScopeItemIds: string[] };

/** Rooms in the order they were first spoken (row order), with "Whole job" last; extra rooms (session only) after. */
export function roomsOf(lines: readonly Pick<RoomRow, "room">[], extra: readonly string[] = []): string[] {
  const seen: string[] = [];
  for (const name of [...lines.map(line => line.room), ...extra]) if (name !== WHOLE_JOB && !seen.includes(name)) seen.push(name);
  return lines.some(line => line.room === WHOLE_JOB) || extra.includes(WHOLE_JOB) ? [...seen, WHOLE_JOB] : seen;
}

/** A room's subtotal with the quote's own line rule; the job total is the sum of these to the penny. */
export function roomTotal(lines: readonly (Priced & Pick<RoomRow, "room">)[], room: string) {
  return runningTotal(lines.filter(line => line.room === room));
}

export function roomTotalLabel(total: ReturnType<typeof runningTotal>): string {
  if (!total.counted) return "No rows yet";
  return total.complete ? pounds(total.pence) : `${pounds(total.pence)} · incomplete: ${total.unpriced} ${total.unpriced === 1 ? "row needs" : "rows need"} a price`;
}

/** A room name as the review contract stores it: trimmed, 1 to 100 characters. */
export function roomName(text: string): string | null {
  const name = text.trim();
  return name.length >= 1 && name.length <= 100 ? name : null;
}

/**
 * A one-price row names its room ("Bathroom: Tile the floor; …"). When that row goes to another room, by a move, a
 * rename or a merge of rooms, its prefix follows, so the customer never reads bathroom work under a Kitchen heading
 * (#1132 review; second desktop review P2-9). Any other words the builder typed are kept as they are. If the new name
 * cannot fit the 500-character description, the old prefix is still dropped.
 */
function withRoom<L extends Pick<RoomRow, "room">>(line: L, to: string): L {
  const named = line as L & { description?: unknown; parentScopeItemIds?: unknown }, prefix = `${line.room}: `;
  const combined = Array.isArray(named.parentScopeItemIds) && named.parentScopeItemIds.length > 1;
  if (!combined || typeof named.description !== "string" || !named.description.startsWith(prefix)) return { ...line, room: to };
  const rest = named.description.slice(prefix.length);
  return { ...line, room: to, description: to.length + 2 + rest.length <= 500 ? `${to}: ${rest}` : rest };
}

/** Moving a row changes its room, and a one-price row's room prefix with it. */
export function moveToRoom<L extends Pick<RoomRow, "id" | "room">>(lines: readonly L[], id: string, room: string): L[] {
  return lines.map(line => line.id === id ? withRoom(line, room) : line);
}

/** Renaming a room, or merging it into another, moves every row in it and keeps their order. */
export function renameRoom<L extends Pick<RoomRow, "room">>(lines: readonly L[], from: string, to: string): L[] {
  return lines.map(line => line.room === from ? withRoom(line, to) : line);
}

/** An absorbed row as the one-price scope names it: its own words, plus its quantity and unit unless it is one item. */
export function absorbedText(line: { description: string; quantity: string | null; unit: string | null }): string {
  const description = line.description.trim(), quantity = line.quantity?.trim(), unit = line.unit?.trim();
  if (!quantity || (quantity === "1" && (!unit || unit === "item"))) return description;
  return !unit || unit === "item" ? `${description} (× ${quantity})` : `${description} (${quantity} ${unit})`;
}

/**
 * The one-price row's scope text: every absorbed row's own words, quantity and unit, in order, so the confirmed
 * scope and the customer's quote still name all the work ("Bathroom: tile the floor; fit doors (6 door)").
 * Nothing is ever cut: when it can't fit the 500-character description, this returns null and the room can't be
 * quoted as one price (use the quote's room-total display, which keeps every row).
 */
export function onePriceDescription(room: string, rows: readonly { description: string; quantity: string | null; unit: string | null }[]): string | null {
  const items = rows.map(absorbedText).filter(Boolean);
  const text = items.length ? `${room}: ${items.join("; ")}` : `${room}: all work as described`;
  return text.length <= 500 ? text : null;
}

/**
 * "One price for the room". One counted row: its price is set in place, as one item. Two or more: one new row at the
 * typed figure, recording every row it covers as its parents (a merge), so the room has one row and one price.
 */
/** #1132 review: rows whose wording says a price. One price for the room would carry those words to the customer
 * next to a single figure, so the row is reworded first (the wording is editable here, before scope is confirmed). */
export function onePricePricedWording<R extends { description: string; unit?: string | null }>(absorbed: readonly R[]): R[] {
  // Fourth desktop review P2-7: the unit is folded into the one-price row's words ("Labour (2 day (£180/day))"), so it is checked too.
  return absorbed.filter(row => statesPrice(row.description) || (typeof row.unit === "string" && statesPrice(row.unit)));
}
/** True when the room's work cannot be named in one 500-character price row, so one price is not offered (#1132). */
export function onePriceBlocked(room: string, absorbed: readonly { description: string; quantity: string | null; unit: string | null }[]): boolean {
  if (onePricePricedWording(absorbed).length) return true;
  if (absorbed.length === 1) return absorbedText(absorbed[0]!).length > 500;
  return absorbed.length > 1 && onePriceDescription(room, absorbed) === null;
}

export function onePriceForRoom<L extends RoomRow & { origin: "proposal" | "human"; category: string; unit: string | null;
  dismissalReason: string | null; sourceExcerpt: string | null; priceBasis?: "room_total" | null | undefined }>(lines: readonly L[], room: string, pence: number, newId: () => string): L[] {
  const absorbed = lines.filter(line => line.room === room && countsTowardTotal(line));
  if (!absorbed.length) return [...lines];
  if (onePriceBlocked(room, absorbed)) return [...lines];
  // One row is priced in place (V2-SQ-N pins dismissing that row afterwards); several rows become one combined row.
  // #1132: a measured row keeps its measure in its words ("Lay flooring (20 m²)"), so the commitment is never lost behind "1 item".
  if (absorbed.length === 1) return lines.map(line => line.id === absorbed[0]!.id
    // #1132 P1-5 (migration 2108): the row records that it is the room's one price, so the fixed price survives reload.
    ? { ...line, description: absorbedText(line), quantity: "1", unit: "item", unitPricePence: pence, disposition: "accepted", priceBasis: "room_total" } : line);
  const description = onePriceDescription(room, absorbed);
  const first = absorbed[0]!;
  const child = { ...first, id: newId(), scopeItemId: newId(), origin: "human" as const, description: description!, room,
    quantity: "1", unit: "item", unitPricePence: pence, disposition: "accepted", dismissalReason: null,
    // #1165 review 7309480237 P1: the combined row is the room's one price, whatever the first absorbed row recorded.
    parentScopeItemIds: absorbed.map(line => line.scopeItemId), sourceExcerpt: null, priceBasis: "room_total" } as L;
  return lines.map(line => absorbed.includes(line) ? { ...line, disposition: "merged" } : line).concat(child);
}

/** The note on a one-price room row: what the rows came to, beside the room price, never a second total. */
export function onePriceNote(itemised: ReturnType<typeof combinedPrice>, pence: number): string {
  return itemised.unitPricePence === null ? `Itemised incomplete · room price ${pounds(pence)}` : `Itemised came to ${pounds(itemised.unitPricePence)} · room price ${pounds(pence)}`;
}

/** A room-keyed lookup that reads only the record's own keys, so a room named "constructor" is just a room (#1132 review). */
export function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}
