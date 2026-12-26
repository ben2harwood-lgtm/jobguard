import { NOT_VAT_REGISTERED, type QuoteLine } from "@jobguard/core";

/**
 * CW-11c (V2 only): the quote editor prices lines in the job's VAT mode, as the server stores them. The workspace read
 * names the mode (`taxTreatment`); main sends none and nothing changes there.
 */
export function stampTreatment(lines: QuoteLine[], treatment: string | undefined): QuoteLine[] {
  return treatment ? lines.map(line => line.taxTreatment === treatment ? line : { ...line, taxTreatment: treatment }) : lines;
}

/**
 * The editor's totals. On V2 the job's mode from the server wins over whatever the lines say (the server stamps it on
 * every line it saves). Otherwise a quote with any line priced without VAT is a no-VAT quote, and every line is shown that way.
 */
export function quoteVatInput(lines: QuoteLine[], jobTreatment?: string): { lines: QuoteLine[]; allowNotVatRegistered: boolean } {
  const stamped = stampTreatment(lines, jobTreatment);
  const noVat = stamped.some(line => line.taxTreatment === NOT_VAT_REGISTERED);
  return { lines: noVat ? stampTreatment(stamped, NOT_VAT_REGISTERED) : stamped, allowNotVatRegistered: noVat };
}

/** The read-only tax line the editor shows for a job's VAT mode. */
export function taxPolicyText(treatment: string): string {
  return treatment === NOT_VAT_REGISTERED ? "No VAT (not VAT-registered)" : "Illustrative standard VAT at 20%";
}
