import { describe, expect, it } from "vitest";
import { STAGE_CREDIT_NOTES_MAX, stageCreditCountAllowed, stageCreditIssueV1, stageCreditPreviewV1, stageCreditTax, stageVat } from "./v2-stage-invoice-repository.js";

// CREDIT-NOTE B (2373): the VAT a credit takes off a deposit or stage invoice, as the insert's trigger checks it again.
const vat = (net: bigint) => ({ netPence: net, taxPence: stageVat(net), vatNumber: "GB123456789" });

describe("stageCreditTax", () => {
  it("is half up on the cumulative credited net, and exactly the VAT left for the credit that reaches the full net", () => {
    const stage = vat(89_400n); // £894.00 + £178.80
    expect(stageCreditTax(stage, 0n, 0n, 10_000n)).toBe(2_000n);
    expect(stageCreditTax(stage, 10_000n, 2_000n, 79_400n)).toBe(15_880n);
    // Every split adds up to the invoice's own VAT, never a penny more or less.
    for (const split of [[1n, 89_399n], [3n, 3n, 89_394n], [33_333n, 33_333n, 22_734n], [89_400n]]) {
      let net = 0n, tax = 0n;
      for (const part of split) { const t = stageCreditTax(stage, net, tax, part)!; expect(t).toBeGreaterThanOrEqual(0n); net += part; tax += t; }
      expect([net, tax]).toEqual([89_400n, stage.taxPence]);
    }
  });
  it("never takes more than is left, nor nothing", () => {
    const stage = vat(3n);
    expect(stageCreditTax(stage, 0n, 0n, 4n)).toBeNull();
    expect(stageCreditTax(stage, 2n, 0n, 2n)).toBeNull();
    expect(stageCreditTax(stage, 0n, 0n, 0n)).toBeNull();
    expect(stageCreditTax(stage, 0n, 0n, 1n)).toBe(0n);
    expect(stageCreditTax(stage, 1n, 0n, 2n)).toBe(1n);
  });
  it("a stage invoice with no VAT number credits no VAT", () => {
    expect(stageCreditTax({ netPence: 50_000n, taxPence: 0n, vatNumber: null }, 0n, 0n, 50_000n)).toBe(0n);
    expect(stageCreditTax({ netPence: 50_000n, taxPence: 0n, vatNumber: null }, 0n, 0n, 1_234n)).toBe(0n);
  });
});

describe("stage credit commands", () => {
  const id = "19000000-0000-4000-8000-0000000000aa";
  it("take whole pence from 1p, a trimmed reason of 3 to 240, and nothing else", () => {
    const issue = { version: "v2-stage-invoice.credit.v1", commandId: id, stageInvoiceId: id, netPence: 100, taxPence: 20, reason: "  Wrong tiles " };
    expect(stageCreditIssueV1.parse(issue).reason).toBe("Wrong tiles");
    for (const bad of [{ netPence: 0 }, { netPence: 1.5 }, { taxPence: -1 }, { reason: " no " }, { reason: "x".repeat(241) }, { extra: 1 }]) {
      expect(stageCreditIssueV1.safeParse({ ...issue, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(stageCreditPreviewV1.safeParse({ version: "v2-stage-invoice.credit-preview.v1", stageInvoiceId: id, netPence: 1 }).success).toBe(true);
    expect(stageCreditPreviewV1.safeParse({ version: "v2-stage-invoice.credit-preview.v1", stageInvoiceId: id, netPence: 0 }).success).toBe(false);
  });
});

describe("CREDIT-NOTE B review P3: at most 20 credit notes on one invoice", () => {
  it("allows up to 19, and a 20th only when it takes all that is left", () => {
    expect(STAGE_CREDIT_NOTES_MAX).toBe(20);
    expect(stageCreditCountAllowed(0, false)).toBe(true);
    expect(stageCreditCountAllowed(18, false)).toBe(true);
    expect(stageCreditCountAllowed(19, false)).toBe(false);
    expect(stageCreditCountAllowed(19, true)).toBe(true);
    expect(stageCreditCountAllowed(20, true)).toBe(false);
  });
});
