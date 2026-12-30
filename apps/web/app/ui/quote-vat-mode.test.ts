import { describe, expect, it } from "vitest";
import { evaluateDraftQuote, M1_QUOTE_POLICY, type QuoteLine } from "@jobguard/core";
import { quoteVatInput, stampTreatment, taxPolicyText } from "./quote-vat-mode";

// CW-11c: the quote editor's totals follow the job's VAT mode the server names; main sends none.
const line = (n: number, taxTreatment = "standard_rate_20"): QuoteLine => ({ id: `00000000-0000-4000-8000-00000000000${n}`,
  scopeItemId: `00000000-0000-4000-8000-00000000010${n}`, scopeRevisionId: `00000000-0000-4000-8000-00000000020${n}`, description: `Line ${n}`,
  origin: "captured", included: true, exclusionReason: null, quantity: "1", unit: "item", unitRatePence: 72555, discountPercent: "0",
  taxTreatment, rateProvenance: "entered", category: null, region: null });
const evaluate = (lines: QuoteLine[]) => evaluateDraftQuote({ currency: "GBP", taxPolicyVersion: M1_QUOTE_POLICY.taxPolicyVersion, ...quoteVatInput(lines) });

describe("CW-11c quote editor VAT mode", () => {
  it("a no-VAT job's lines are stamped on load, and the totals add no VAT", () => {
    const stamped = stampTreatment([line(1), line(2)], "not_vat_registered");
    expect(stamped.map(item => item.taxTreatment)).toEqual(["not_vat_registered", "not_vat_registered"]);
    const result = evaluate(stamped);
    expect([result.totals.net.pence, result.totals.tax.pence, result.totals.total.pence]).toEqual([145110, 0, 145110]);
    expect(result.totals.taxGroups[0]!.treatment).toBe("not_vat_registered");
  });

  it("a line added on screen after load joins the job's no-VAT mode instead of mixing", () => {
    const result = evaluate([line(1, "not_vat_registered"), line(2)]);
    expect(result.issuable).toBe(true);
    expect(result.totals.tax.pence).toBe(0);
  });

  it("with no mode named (main, or a registered firm) nothing changes", () => {
    const lines = [line(1), line(2)];
    expect(stampTreatment(lines, undefined)).toBe(lines);
    expect(quoteVatInput(lines)).toEqual({ lines, allowNotVatRegistered: false });
    expect(evaluate(lines).totals.tax.pence).toBe(29022);
  });
});

describe("CW-11c outside review: the editor follows the job's VAT mode from the server", () => {
  it("a job priced without VAT shows no VAT even if its lines were switched to the standard rate in the editor", () => {
    const switched = [line(1), line(2)].map(item => ({ ...item, taxTreatment: "standard_rate_20" }));
    const input = quoteVatInput(switched, "not_vat_registered");
    expect(input.allowNotVatRegistered).toBe(true);
    expect(input.lines.every(item => item.taxTreatment === "not_vat_registered")).toBe(true);
    expect(taxPolicyText("not_vat_registered")).toBe("No VAT (not VAT-registered)");
    expect(taxPolicyText("standard_rate_20")).toBe("Illustrative standard VAT at 20%");
  });
});
