import { NOT_VAT_REGISTERED, type QuoteLine } from "@jobguard/core";

/**
 * CW-11c (V2 only): the quote editor prices lines in the job's VAT mode, as the server stores them. The workspace read
 * names the mode (`taxTreatment`); main sends none and nothing changes there.
 */
export function stampTreatment(lines: QuoteLine[], treatment: string | undefined): QuoteLine[] {
  return treatment ? lines.map(line => line.taxTreatment === treatment ? line : { ...line, taxTreatment: treatment }) : lines;
}

/** The editor's totals: a quote with any line priced without VAT is a no-VAT quote, and every line is shown that way. */
export function quoteVatInput(lines: QuoteLine[]): { lines: QuoteLine[]; allowNotVatRegistered: boolean } {
  const noVat = lines.some(line => line.taxTreatment === NOT_VAT_REGISTERED);
  return { lines: noVat ? stampTreatment(lines, NOT_VAT_REGISTERED) : lines, allowNotVatRegistered: noVat };
}
