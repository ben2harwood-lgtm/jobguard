import { workOrderOverviewV1, workOrderRevisionsV1 } from "@jobguard/core";

export type Order = { id: string; reference: string; works: { code: string; unit: string; quantity: string | null }[] };

/** The job's order and each work code on it, when this person may read them; otherwise the code is typed by hand. */
export async function loadOrder(jobId: string, read: typeof fetch = fetch): Promise<Order | null> {
  try {
    const list = await read("/api/contractor/work-order-imports", { cache: "no-store" });
    if (!list.ok) return null;
    const order = workOrderOverviewV1.parse(await list.json()).orders.find(item => item.jobId === jobId);
    if (!order) return null;
    const detail = await read(`/api/contractor/work-orders/${order.id}/revisions`, { cache: "no-store" });
    if (!detail.ok) return { id: order.id, reference: order.reference, works: [] };
    const found = workOrderRevisionsV1.parse(await detail.json());
    const lines = found.revisions.find(item => item.revision === found.currentRevision)?.lines ?? [];
    const works = new Map<string, Order["works"][number]>();
    // A quantity is shown only when the order says it on a single line: nothing is added up here.
    for (const line of lines) works.set(line.sorCode, { code: line.sorCode, unit: line.unit, quantity: works.has(line.sorCode) ? null : line.quantity.replace(/\.0+$/u, "") });
    return { id: order.id, reference: order.reference, works: [...works.values()] };
  } catch { return null; }
}
