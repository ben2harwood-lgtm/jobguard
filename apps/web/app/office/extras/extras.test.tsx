import React from "react";
import { extraWorkActionsV1, extraWorkStatesV1 } from "@jobguard/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RecordView } from "./[extraId]/record";
import { story, type ClaimRecord } from "./[extraId]/story";
import { ExtrasView } from "./extras-list";
import { loadExtras, type ExtrasData } from "./load";
import { inStage, nextStepWords, stageCounts, stageFrom, stageOf, stages, type ExtraRow, type Stage } from "./model";

const row = (id: string, state: keyof typeof stageOf, over: object = {}) => ({ jobId: "j", extraId: id, description: `Work ${id}`, orderReference: `REF-${id}`,
  raisedAt: `2026-12-0${id}T09:00:00Z`, state, nextAction: "price", ...over }) as ExtraRow;
const view = (rows: ExtraRow[], over: Partial<{ stage: Stage; q: string; unreadable: number; truncated: boolean }> = {}) => renderToStaticMarkup(<ExtrasView
  loaded={{ status: "ready", data: { rows, unreadable: over.unreadable ?? 0, truncated: over.truncated ?? false } }} q={over.q ?? ""} finished={false} stage={over.stage ?? null}
  onStage={() => {}} onFinished={() => {}} onRetry={() => {}}/>);

describe("the six stages", () => {
  it("reads a stage from the address, and shows all for anything else", () => {
    expect(stageFrom("bill")).toBe("Bill");
    for (const other of ["Bill", "billing", "", undefined, ["bill"]]) expect(stageFrom(other)).toBeNull();
  });
  it("leaves an extra already on the client's order out of Bill, in both Bill states", () => {
    for (const state of ["approved_not_exported", "exported_not_billed"] as const) {
      const row: ExtraRow = { jobId: "j", extraId: state, description: "d", orderReference: "r", raisedAt: "2026-12-01T00:00:00Z", state, nextAction: "export" };
      expect(inStage(row, "Bill")).toBe(true);
      expect(inStage({ ...row, onClientOrder: true }, "Bill")).toBe(false);
      expect(stageCounts([{ ...row, onClientOrder: true }]).Bill).toBe(0);
    }
  });
  it("places every work-list state and has words for every action", () => {
    expect(Object.keys(stageOf).sort()).toEqual([...extraWorkStatesV1].sort());
    expect(Object.keys(nextStepWords).sort()).toEqual([...extraWorkActionsV1].sort());
  });
  it("counts each stage, leaving finished-without-a-bill out", () => {
    const counts = stageCounts([row("1", "waiting_for_pricing"), row("2", "approved_not_exported"), row("3", "exported_not_billed"), row("4", "rejected"), row("5", "included_withdraw")]);
    expect(counts).toEqual({ Capture: 0, Price: 1, Check: 0, Decide: 0, Bill: 2, Prove: 0 });
    expect(stages).toHaveLength(6);
  });
});

describe("the list", () => {
  const rows = [row("2", "approved_not_exported", { nextAction: "export" }), row("1", "waiting_for_pricing")];
  it("lists oldest first and filters by stage", () => {
    expect(view(rows).indexOf("REF-1")).toBeLessThan(view(rows).indexOf("REF-2"));
    expect(view(rows, { stage: "Bill" })).toContain("1 extra approved and not billed.");
    expect(view(rows, { stage: "Bill" })).not.toContain("REF-1");
    expect(view(rows, { stage: "Prove" })).toContain("Nothing at this stage.");
    expect(view([], { q: "X" })).toContain("Nothing matches. Try a work order number.");
  });
  it("never drops what it couldn't show silently", () => {
    expect(view(rows, { unreadable: 3 })).toContain("3 extras couldn&#x27;t be shown.");
    expect(view(rows, { truncated: true })).toContain("Showing the first 2.");
  });
  it("searches a typed code as a work order and as a rate code, once each", async () => {
    const read = vi.fn(async () => new Response(JSON.stringify({ items: [row("1", "rejected")], unreadable: [], truncated: false }))) as unknown as typeof fetch;
    const loaded = await loadExtras({ q: "WO 1&2", finished: false }, read);
    expect((read as unknown as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0])).toEqual([
      "/api/contractor/extra-claim-search?status=all&limit=200&orderReference=WO%201%262", "/api/contractor/extra-claim-search?status=all&limit=200&rateCode=WO%201%262"]);
    expect((loaded as { data: ExtrasData }).data.rows).toHaveLength(1);
  });
});

const exact = (n: string) => ({ numerator: n, denominator: "1" });
const record = (over: Partial<ClaimRecord> = {}): ClaimRecord => ({ jobId: "j", extraId: "e", order: { currentRevision: { reference: "REF-1", lines: [] } },
  origin: { description: "Sill", raisedAt: "2026-12-01T09:00:00Z", photoEvidenceId: "p", residentConfirmationEvidenceId: null }, pricing: [], entitlement: { current: { validDecision: null } },
  requests: [], billing: { exportLine: null, invoiceLines: [] }, history: [], ...over });
const marks = (r: ClaimRecord) => story(r, p => `£${p / 100}`).map(s => `${s.stage}:${s.mark}`);
const priced = { pricing: [{ netPence: 8640, recordedAt: "2026-12-02T09:00:00Z" }] };
const request = (status: string, reasonCode: string | null = null) => ({ status, netPence: 8640, openedAt: "2026-12-03T09:00:00Z",
  outcome: status === "pending" ? null : { kind: status, reasonCode, recordedAt: "2026-12-04T09:00:00Z" } });

describe("one extra's story", () => {
  it("says only what is recorded", () => {
    const fresh = story(record(), String);
    expect(fresh[0]!.text).toBe("Logged with a photo.");
    expect(marks(record())).toEqual(["Capture:done", "Price:now", "Check:next", "Decide:next", "Bill:next", "Prove:next"]);
  });
  it("does not claim a check that never happened", () => {
    const approved = story(record({ ...priced, requests: [request("approved")] }), String);
    expect(approved[2]).toMatchObject({ mark: "done", text: "No check decision recorded." });
    expect(approved[4]).toMatchObject({ mark: "now", text: "Not sent to billing yet." });
  });
  it("stops at a rejection or withdrawal, with the reason and nothing after it", () => {
    const rejected = story(record({ ...priced, requests: [request("rejected", "price_too_high")] }), String);
    expect(rejected.at(-1)).toMatchObject({ mark: "stopped", text: "Not approved. Price too high." });
    const withdrawn = record({ history: [{ at: "2026-12-02T09:00:00Z", kind: "event", detail: { kind: "withdrawn", reasonCode: "not_done" } }] });
    expect(story(withdrawn, String).at(-1)).toMatchObject({ mark: "stopped", text: "Withdrawn. Not done." });
    expect(marks(withdrawn)).toEqual(["Capture:done", "Decide:stopped"]);
  });
  it("calls it paid only when nothing is owed and money was received", () => {
    const invoiced = (paid: string, owed: string) => record({ ...priced, requests: [request("approved")],
      billing: { exportLine: { exportedAt: "2026-12-05T09:00:00Z" }, invoiceLines: [{ invoiceNumber: "INV-1", rejected: false, paidNet: exact(paid), balance: exact(owed) }] } });
    expect(marks(invoiced("8640", "0")).at(-1)).toBe("Prove:done");
    expect(story(invoiced("100", "8540"), String).at(-1)).toMatchObject({ mark: "now", text: "Part paid." });
    // Credited in full: nothing owed, nothing received.
    expect(marks(invoiced("0", "0")).at(-1)).toBe("Prove:now");
  });
  it("shows the story, the export and everything recorded", () => {
    const page = renderToStaticMarkup(<RecordView loaded={{ status: "ready", data: record(priced) }} exporting={false} exportFailed={false} onExport={() => {}} onRetry={() => {}}/>);
    expect(page).toContain("Export the record");
    expect(page).toContain("Everything recorded");
    expect(page).toContain("£86.40");
  });
});
