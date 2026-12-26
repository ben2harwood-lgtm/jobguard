import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotReceiptPanel, type PilotReceipt } from "./pilot-receipts";

const noop = () => {};
const panel = (receipts: PilotReceipt[], balancePence = 12_345, extra: { paused?: boolean; error?: string } = {}) => renderToStaticMarkup(
  <PilotReceiptPanel balancePence={balancePence} receipts={receipts} busy={false} paused={extra.paused ?? false} error={extra.error ?? ""}
    onRecord={noop} onUndo={noop} onCheckAgain={noop}/>);

describe("PILOT-RECEIPTS: recording a payment the builder has already received", () => {
  it("says plainly the money was paid outside the app and that nothing is taken or sent; no practice wording or ids", () => {
    const html = panel([]);
    expect(html).toContain("Record a payment you&#x27;ve received");
    expect(html).toContain("Use this once your customer&#x27;s money is in your bank or in your hand. Complete Works takes no payment and sends nothing to your customer.");
    expect(html).toContain("Record payment");
    expect(html).toContain("No payments recorded yet.");
    // The amount box offers what is still owed; the reference starts empty for the builder's own bank reference.
    expect(html).toMatch(/data-testid="pilot-receipt-amount"[^>]*value="123.45"/u);
    expect(html).toMatch(/data-testid="pilot-receipt-reference"[^>]*value=""/u);
    expect(html).not.toMatch(/practice|sandbox|fictional|synthetic|simulated|example\.invalid|recovery principal|base credit/iu);
  });

  it("lists part payments by date, amount, method and reference with an undo, and shows an undone one with its reason; no ids", () => {
    const id1 = "11111111-1111-4111-8111-111111111111", id2 = "22222222-2222-4222-8222-222222222222";
    const html = panel([
      { id: id1, paidOn: "2027-01-05", amountPence: 5_000, method: "bank_transfer", reference: "GREEN DEP", reversed: false },
      { id: id2, paidOn: "2027-01-06", amountPence: 5_000, method: "cash", reference: "Typed twice", reversed: true, reversalReason: "Recorded by mistake" },
    ], 13_000);
    expect(html).toContain("05/01/2027 · £50.00 · Bank transfer · GREEN DEP");
    expect(html).toContain("06/01/2027 · £50.00 · Cash · Typed twice");
    expect(html).toContain("Undone: Recorded by mistake. This payment no longer counts.");
    expect(html.match(/Undo this payment/gu)?.length).toBe(1);
    // The reason box only opens for the payment being undone, after its Undo is pressed.
    expect(html).not.toContain("pilot-receipt-undo-reason");
    expect(html).not.toContain(id1);
    expect(html).not.toContain(id2);
  });

  it("says when it is saving or re-reading the list, so a tap is never silently lost", () => {
    const html = renderToStaticMarkup(<PilotReceiptPanel balancePence={100} receipts={[]} busy={false} refreshing paused={false} error=""
      onRecord={noop} onUndo={noop} onCheckAgain={noop}/>);
    expect(html).toContain("Updating the payments list…");
    expect(html).not.toMatch(/<fieldset disabled=""/u);
  });

  it("after an unconfirmed save, recording is paused until the builder checks the saved payments", () => {
    const html = panel([], 100, { paused: true, error: "We couldn't confirm whether that was saved. Check the payments below before you record it again." });
    expect(html).toMatch(/<fieldset disabled=""/u);
    expect(html).toContain("Check the payments again");
    expect(html).not.toContain("Saving…");
    expect(html).toContain("We couldn&#x27;t confirm whether that was saved.");
  });
});
