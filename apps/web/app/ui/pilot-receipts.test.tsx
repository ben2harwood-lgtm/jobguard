import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotReceiptPanel, pendingWords, type PilotReceipt } from "./pilot-receipts";

const outcome = async () => "refused" as const;
const panel = (receipts: PilotReceipt[], balancePence = 12_345, extra: { error?: string } = {}) => renderToStaticMarkup(
  <PilotReceiptPanel balancePence={balancePence} receipts={receipts} busy={false} error={extra.error ?? ""}
    onRecord={outcome} onUndo={outcome} onCheckAgain={async () => false}/>);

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

  // Round 3 (R1 A8.4): nothing that depends on the balance can be pressed while the server's list is being read, and the
  // screen says why, so a tap is never silently lost.
  it("says when it is re-reading the list, and holds the form until the server's balance is back", () => {
    const html = renderToStaticMarkup(<PilotReceiptPanel balancePence={100} receipts={[]} busy={false} refreshing error=""
      onRecord={outcome} onUndo={outcome} onCheckAgain={async () => false}/>);
    expect(html).toContain("Updating the payments list…");
    expect(html).toMatch(/<fieldset disabled=""/u);
  });

  it("names the unconfirmed payment and offers only to send that same payment again", () => {
    const entry = { commandId: "33333333-3333-4333-8333-333333333333", paidOn: "2027-01-05", amountPence: 20_000, method: "cash", reference: "Cash" };
    expect(pendingWords(entry)).toBe("We couldn't confirm whether £200.00 (Cash, 05/01/2027, reference Cash) was saved. Send the same payment again to find out. If it was saved, it won't be recorded twice.");
    expect(pendingWords(entry)).not.toContain(entry.commandId);
  });
});
