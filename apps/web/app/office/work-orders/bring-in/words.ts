/** One short sentence for each reason the server can refuse a row. The code stays in "Everything recorded". */
export const rowWords: Record<string, string> = {
  INVALID_ROW: "it isn't a complete work order.",
  UNKNOWN_SOR_CODE: "a work code wasn't in your rates on the day the order was issued.",
  NEGATIVE_QUANTITY: "a quantity is below zero.",
  QUANTITY_PRECISION: "a quantity has more than 6 decimal places.",
  INVALID_QUANTITY: "a quantity isn't a number.",
  MONEY_OUT_OF_RANGE: "the price comes out too large or too small to record.",
  CONTRACTOR_PARTIES_REQUIRED: "the client, contract, site or resident contact is missing.",
  PARTY_NOT_FOUND: "the client, contract or site isn't set up yet.",
  CUSTOMER_TYPE_MISMATCH: "the client is set up as a different kind of customer.",
  NOT_FOUND: "you can't bring in orders for this client.",
  STALE_REVISION: "the order has changed since this file was made.",
  PARTY_CHANGE_REFUSED: "the client, contract, site or resident is different from the first time.",
  ASSIGNMENT_INVALID: "the team or a named operative isn't set up.",
  ORDER_NOT_FOUND: "it cancels an order we don't have.",
  SOR_VERSION_NOT_FOUND: "there were no rates in force on the day the order was issued.",
  AMBIGUOUS_SOR_VERSION: "two sets of rates started on the same day.",
  NEGATIVE_MULTIPLIER: "the contract's adjustment would make the price less than nothing.",
  INVALID_ADJUSTMENT: "the contract's adjustment isn't right.",
  DUPLICATE_LINE_REFERENCE: "two lines have the same client line number.",
};

export const whoCan = "Only an owner, an admin or finance can bring in work orders.";
export const fileWords: Record<string, string> = {
  UNAUTHENTICATED: "Sign in to your practice company first.",
  NOT_FOUND: whoCan,
  TRACK_FORBIDDEN: "Only contracting companies can bring in work orders.",
  MODE_FORBIDDEN: "Bringing in work orders only works in practice for now.",
  COMMAND_CONFLICT: "That clashes with a file brought in earlier. Nothing changed.",
  UPLOAD_NOT_ALLOWED: "In practice you choose one of the example files.",
  DATABASE_UNAVAILABLE: "We couldn't reach your records. Nothing changed. Try again.",
};
export const unknownAnswer = "We couldn't tell if that saved. Check before you press again.";

export function headline(counts: { created: number; revised: number; unchanged: number; rejected: number }) {
  const orders = (n: number) => `${n} ${n === 1 ? "order" : "orders"}`, parts: string[] = [];
  if (counts.created) parts.push(`${orders(counts.created)} brought in`);
  if (counts.revised) parts.push(`${orders(counts.revised)} updated`);
  if (counts.unchanged) parts.push(`${counts.unchanged} already up to date`);
  if (counts.rejected) parts.push(`${counts.rejected} ${counts.rejected === 1 ? "row" : "rows"} to look at`);
  return parts.length ? `${parts.join(", ")}.` : "Nothing was in that file.";
}

/** Plainer words for the three practice files. Any other file keeps the server's own description. */
export const sampleWords: Record<string, string> = {
  starter_orders: "Five good orders. Bring this one in first.",
  orders_with_errors: "Two good orders and five with a problem, so you can see what happens.",
  revised_orders: "Changes to the first file: two changed, one cancelled, one the same. Bring in the first file before this.",
};
