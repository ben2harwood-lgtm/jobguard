import { money } from "./money.js";
import { candidateM1TaxPolicy } from "./tax.js";

const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const pounds = (pence: number) => `${pence < 0 ? "−" : ""}${gbp.format(Math.abs(pence) / 100)}`;

/**
 * CW-47 extras send: one extra's price in the words the customer reads, in the email and on the page.
 * VAT follows the job's accepted quote: added at the standard rate when the quote charged VAT, and never shown
 * when it didn't (a builder who isn't VAT-registered, CW-11c).
 */
export function pilotExtraPrice(pence: number, vatCharged: boolean) {
  if (!vatCharged) return { netPence: pence, vatPence: 0, totalPence: pence, words: `${pounds(pence)} (no VAT charged)`, total: pounds(pence), totalLabel: "Total (no VAT charged)" };
  const vat = candidateM1TaxPolicy.calculateGroup(money(pence), "standard_rate_20").pence;
  return { netPence: pence, vatPence: vat, totalPence: pence + vat, words: `${pounds(pence)} plus VAT ${pounds(vat)} (${pounds(pence + vat)} in total)`,
    total: pounds(pence + vat), totalLabel: "Total including VAT" };
}
