import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { loadOrders, OrdersView, type Loaded } from "./screen";

vi.stubGlobal("React", React);
const id = "01960000-0000-7000-8000-000000000001";
const order = { id, reference: "WO-1", jobId: id, jobStatus: "live", clientName: "Fictional Homes", status: "ordered" as const, revision: 1, priority: "routine" as const, issuedOn: "2026-12-01", netTotalPence: 8640 };
const overview = { version: "work-order-overview.v1" as const, environment: "synthetic_demo" as const, realExternalActions: 0 as const, samples: [], batches: [], orders: [order], register: { q: "", page: 1, more: false } };
const view = (loaded: Loaded) => renderToStaticMarkup(<OrdersView loaded={loaded} onPage={() => {}} onRetry={() => {}} onClear={() => {}}/>);

describe("the work orders list", () => {
  it("says the date and money in words people read, and leaves out what is ordinary", () => {
    const html = view(overview);
    expect(html).toContain("1 December 2026");
    expect(html).toContain("£86.40");
    expect(html).not.toContain("Revision");
    expect(html).not.toContain("Urgent");
  });
  it("shows a revision and a priority when there is one", () => {
    const html = view({ ...overview, orders: [{ ...order, revision: 2, priority: "emergency" }] });
    expect(html).toContain("Revision 2");
    expect(html).toContain("Emergency");
  });
  it("never shows an empty list for a failed or refused read", async () => {
    expect(view("failed")).toContain("didn&#x27;t load");
    expect(view("refused")).toContain("can&#x27;t see work orders");
    const answer = (status: number) => loadOrders("", 1, vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch);
    expect(await answer(503)).toBe("failed");
    expect(await answer(404)).toBe("refused");
  });
  it("says when nothing matches a search", () => {
    expect(view({ ...overview, orders: [], register: { q: "zz", page: 1, more: false } })).toContain("No orders match “zz”.");
  });
});
