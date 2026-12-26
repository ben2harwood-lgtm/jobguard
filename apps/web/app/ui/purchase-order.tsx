"use client";
import { jobPageFetch as fetch } from "./job-page-fetch";

import { useCallback, useEffect, useRef, useState } from "react";
import { parsePoundsToPence } from "@jobguard/core";
import { materialsCommandFor, useMaterialsCommand } from "./materials-command";
import { canApproveOrder, orderMatchesForm, orderPollShown, pollWithoutPileUp } from "./purchase-order-state";

type Order = {
  draftId: string;
  revisionId: string;
  revision: number;
  quantity: string;
  unitPricePence: number;
  orderNetPence: number;
  agreedNetPence: number;
  differencePence: number;
  recipient: string;
  requiredDate: string;
  authorityHash: string;
  status: string;
  outboxEffectCount: number;
  availability: string;
  preventedFeePence: number;
};

const pounds = (pence: number) =>
  `${pence < 0 ? "−" : ""}£${(Math.abs(pence) / 100).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

export function PurchaseOrder({ jobId }: { jobId: string }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [requirementId, setRequirementId] = useState("");
  const panel = useRef<HTMLElement | null>(null);
  const [error, setError] = useState("");
  const flow = materialsCommandFor(jobId);
  const [quantity, setQuantity] = useState("10");
  const [unitPrice, setUnitPrice] = useState("25.00");
  const [recipient, setRecipient] = useState("orders@fictional-merchant.invalid");
  const [requiredDate, setRequiredDate] = useState("2026-10-01");

  const load = useCallback(async () => {
    await flow.read("purchase-order", async () => {
      const [materialsResponse, orderResponse] = await Promise.all([
        fetch(`/api/jobs/${jobId}/materials`, { cache: "no-store" }),
        fetch(`/api/jobs/${jobId}/purchase-orders`, { cache: "no-store" }),
      ]);
      if (!materialsResponse.ok || !orderResponse.ok) throw new Error("Could not refresh purchase order");
      return { materials: (await materialsResponse.json()).materials, order: (await orderResponse.json()).order };
    }, next => { setRequirementId(next.materials[0]?.id ?? ""); setOrder(next.order); }, () => { setOrder(null); setRequirementId(""); });
  }, [jobId, flow]);
  const { busy, run } = useMaterialsCommand(jobId, load);
  const form = { quantity, unitPrice, recipient, requiredDate };
  const mayApprove = canApproveOrder(order, form, busy);

  useEffect(() => {
    void load().catch(() => setError("Could not refresh purchase order"));
  }, [load]);
  useEffect(() => {
    if (requirementId) return;
    // Folded away or in a background tab, it waits: nothing is read until the panel is on screen again.
    // A tick also waits while the previous read is still out (QD-08), so a slow server never piles reads up.
    const timer = setInterval(pollWithoutPileUp(() => load().catch(() => setError("Could not refresh purchase order")),
      () => flow.isBusy() || !orderPollShown(panel.current, document)), 1_500);
    return () => clearInterval(timer);
  }, [requirementId, load, flow]);
  async function revise() {
    setError("");
    try {
      await run(async () => {
        const unitPricePence = parsePoundsToPence(unitPrice);
        const response = await fetch(`/api/jobs/${jobId}/purchase-orders/revisions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: "purchase-order-draft.v1",
            requirementId,
            quantity,
            unitPricePence,
            recipient,
            requiredDate,
            expectedRevision: order?.revision ?? 0,
          }),
        });
        if (!response.ok) throw new Error((await response.json()).code);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview order");
    }
  }

  async function place() {
    if (!mayApprove || !order) return;
    const approvedOrder = order;
    setError("");
    try {
      await run(async () => {
        const commandId = crypto.randomUUID();
        const response = await fetch(`/api/jobs/${jobId}/purchase-orders/placement`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: "purchase-order-placement.v1",
            command: {
              version: "command.v1",
              commandId,
              authorizationId: crypto.randomUUID(),
              commandType: "purchase_order.simulate",
              semanticKey: `purchase-order:${approvedOrder.draftId}`,
              actorMembershipId: "d1500000-0000-4000-8000-000000000003",
              subjectType: "purchase_order_revision",
              subjectRef: approvedOrder.revisionId,
              action: {
                actionType: "purchase_order.simulate",
                recipient: approvedOrder.recipient,
                contentHash: approvedOrder.authorityHash,
                aggregateRevision: approvedOrder.revision,
                amountPence: approvedOrder.orderNetPence,
                currency: "GBP",
                policyVersion: "synthetic-po.v1",
                expiresAt: "2099-01-01T00:00:00.000Z",
              },
            },
          }),
        });
        if (!response.ok) throw new Error((await response.json()).code);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Authority changed — re-confirm this order");
    }
  }

  return <section ref={panel} aria-busy={busy} id="purchase-orders" className="materials-panel">
    <h2>Check a purchase order</h2>
    <p>Use the supplied fictional order only. No supplier is contacted and no order is placed.</p>
    {!requirementId ? <p>Save a material and agreed price before drafting an order.</p> : <form action={revise}>
      <label>Quantity<input name="quantity" inputMode="decimal" disabled={busy} value={quantity} onChange={event => setQuantity(event.target.value)} required /></label>
      <label>Order unit price (£)<input name="price" inputMode="decimal" disabled={busy} value={unitPrice} onChange={event => setUnitPrice(event.target.value)} required /></label>
      <label>Fictional recipient<input name="recipient" type="email" disabled={busy} value={recipient} onChange={event => setRecipient(event.target.value)} required /></label>
      <label>Required date<input name="requiredDate" type="date" disabled={busy} value={requiredDate} onChange={event => setRequiredDate(event.target.value)} required /></label>
      <button className="primary" disabled={busy}>{order ? "Preview changed order" : "Preview proposed order"}</button>
    </form>}
    {error && <p role="alert" tabIndex={-1}>{error}</p>}
    {order && <article>
      <p data-testid="purchase-order-availability">{order.availability}</p>
      <dl>
        <dt>Previewed revision</dt><dd data-testid="order-preview-revision">{order.revision}</dd>
        <dt>Previewed quantity</dt><dd data-testid="order-preview-quantity">{order.quantity}</dd>
        <dt>Previewed recipient</dt><dd data-testid="order-preview-recipient" style={{ overflowWrap: "anywhere" }}>{order.recipient}</dd>
        <dt>Proposed order net</dt><dd data-testid="order-proposed-net">{pounds(order.orderNetPence)}</dd>
        <dt>Recorded agreed net</dt><dd data-testid="order-agreed-net">{pounds(order.agreedNetPence)}</dd>
        <dt>Price difference</dt><dd data-testid="order-price-difference">{pounds(order.differencePence)}</dd>
      </dl>
      {order.differencePence > 0 && <p>This order is {pounds(order.differencePence)} above the recorded agreed price</p>}
      {!orderMatchesForm(order, form) && <p>Unsaved edits — preview the current values before approving.</p>}
      <p data-testid="order-status">{busy ? "Updating order…" : order.status}</p>
      {order.status.startsWith("Simulated") && <><p data-testid="order-net">{pounds(order.orderNetPence)}</p><p data-testid="prevented-fee">{pounds(order.preventedFeePence)}</p></>}
      <button className="primary" type="button" onClick={() => void place()} disabled={!mayApprove}>Approve simulated order</button>
      <p data-testid="purchase-order-outbox-effects">{order.outboxEffectCount}</p>
    </article>}
    <button type="button" disabled={busy} onClick={() => void run(load).catch(() => setError("Could not refresh purchase order"))}>Refresh purchase order</button>
  </section>;
}
