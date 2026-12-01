// Preserve apostrophe/TAB/CR escaping so exported text can be restored.
const firstCharacterNeedsPrefix = /^[=+\-@'\t\r]/u;
const formulaAfterWhitespace = /^[ \t\r]+[=+\-@]/u;
const needsTextPrefix = (text: string, spaceAware: boolean) =>
  firstCharacterNeedsPrefix.test(text) || (spaceAware && formulaAfterWhitespace.test(text));

function encodeCsvCell(value: string | number, numbersAsText: boolean): string {
  const text = String(value);
  // Exports leave typed numbers numeric; SQL billing casts every cell to text first.
  const protect = (numbersAsText || typeof value === "string") && needsTextPrefix(text, true);
  return `"${(protect ? `'${text}` : text).replace(/"/gu, '""')}"`;
}

export function csvCell(value: string | number): string {
  return encodeCsvCell(value, false);
}

// Exact app.cb_csv_cell rule from 2104 (Ben approved as 2089): position 0, or a formula starter after leading
// spaces, tabs or carriage returns. Every cell is text in SQL, so numbers are checked as text too.
export function billingCsvCell(value: string | number): string {
  return encodeCsvCell(value, true);
}

export function restoreCsvCell(value: string): string {
  return value.startsWith("'") && needsTextPrefix(value.slice(1), true) ? value.slice(1) : value;
}
