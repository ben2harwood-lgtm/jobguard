import { countsTowardTotal, lineTotalPence, pounds, roomsOf, runningTotal, WHOLE_JOB } from "./review-pricing";
import type { ReviewCaptureResult } from "./review-proposal";

// V2-SQ-N: the draft's rows grouped by room, in the review screen's order (rooms as first spoken, "Whole job" last).
type Result = ReviewCaptureResult;
export type DraftRow = { id: string; description: string; quantity: string | null; unitPricePence: number | null; room: string; disposition: string };

/** The rows the review screen starts from: the saved review if there is one, else the draft as JobGuard made it. */
export function reviewRows(result: Result): DraftRow[] {
  // Rows saved with the old fixed labels ("Practice job" / "Work") show as the whole job, as the review screen shows them.
  if (result.review) return result.review.lines.map(line => ({ id: line.id, description: line.description, quantity: line.quantity,
    unitPricePence: line.unitPricePence, room: line.room === "Practice job" && line.category === "Work" ? WHOLE_JOB : line.room,
    disposition: line.disposition }));
  // Older drafts (and minimal fixtures) may lack a row id, quantity or room: show them under the whole job.
  return result.proposal.lines.map((line, index) => ({ id: line.id ?? `row-${index}`, description: line.description.value,
    quantity: line.quantity?.value ?? null, unitPricePence: line.unitPricePence.value, room: line.room ?? WHOLE_JOB, disposition: "proposed" }));
}

/** Rooms in order, each with its rows that still count. Rooms with no counted rows are left out. */
export function byRoom(rows: readonly DraftRow[]): { room: string; rows: DraftRow[] }[] {
  const counted = rows.filter(countsTowardTotal);
  return roomsOf(counted).map(room => ({ room, rows: counted.filter(row => row.room === room) })).filter(group => group.rows.length > 0);
}

/** The running total of the counted rows, with the quote's own line rule, and how many still need a price. */
export function draftTotal(rows: readonly DraftRow[]) {
  return runningTotal(rows);
}

/** QD-07: a row's price as the draft shows it. When a quantity multiplies the rate, the line total leads and the rate is
 * labelled "each", so six doors at £50 read £300.00, not £50.00. */
export function draftPriceLabel(row: Pick<DraftRow, "quantity" | "unitPricePence">): string {
  if (row.unitPricePence === null) return "Price needed";
  if (row.quantity === null) return pounds(row.unitPricePence); // older drafts with no quantity: the price as saved
  const total = lineTotalPence(row);
  if (total === row.unitPricePence) return pounds(row.unitPricePence);
  if (total === null) return `${pounds(row.unitPricePence)} each`;
  return `${pounds(total)} (${row.quantity} × ${pounds(row.unitPricePence)} each)`;
}
