import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AddedList, AnswerCard, answerFor, loadOrder, Materials, orderLines, RecordForm } from "./screen";

vi.stubGlobal("React", React);

describe("materials on one job", () => {
  it("asks the question, with the form closed", () => {
    const html = renderToStaticMarkup(<Materials jobId="j"/>);
    expect(html).toContain("Did stores send more than the order?");
    expect(html).toContain("Add a stores record");
    expect(html).not.toContain("<form");
  });
  it("answers from what the server said and never from its own sum", () => {
    expect(answerFor("materials", true, {})).toEqual({ kind: "saved" });
    expect(answerFor("evaluate", true, { promptIds: ["a"] })).toEqual({ kind: "found", count: 1 });
    expect(answerFor("evaluate", true, { promptIds: [] })).toEqual({ kind: "nothing" });
    expect(answerFor("evaluate", true, { promptIds: ["old"], quarantinedComparisons: 1 })).toEqual({ kind: "hold" });
  });
  it("keeps refusals plain, with no codes", () => {
    for (const code of ["NOT_FOUND", "PROMPT_CONFLICT", "JOB_NOT_LIVE", "SOMETHING_NEW", undefined]) {
      const html = renderToStaticMarkup(<AnswerCard answer={answerFor("materials", false, { code })} jobId="j"/>);
      expect(html).toContain("role=\"alert\"");
      expect(html).not.toMatch(/[A-Z]{3,}_/);
    }
  });
  it("offers the order's own lines and never adds quantities together", () => {
    expect(orderLines([{ sorCode: "A", unit: "m", quantity: "10" }, { sorCode: "A", unit: "m", quantity: "2" }, { sorCode: "B", unit: "item", quantity: "1" }]))
      .toEqual([{ code: "A", unit: "m", quantity: null }, { code: "B", unit: "item", quantity: "1" }]);
    const html = renderToStaticMarkup(<RecordForm lines={[{ code: "FENCE-01", unit: "m", quantity: "10.000000" }]} busy={false} onSubmit={() => {}} onClose={() => {}}/>);
    expect(html).toContain("FENCE-01, 10 m on the order");
    expect(html).toContain("Something not on the order");
  });
  it("asks for the two boxes when the order's lines can't be read", async () => {
    expect(await loadOrder("j", vi.fn(async () => new Response("{}", { status: 403 })) as unknown as typeof fetch)).toBeNull();
    const html = renderToStaticMarkup(<RecordForm lines={[]} busy={false} onSubmit={() => {}} onClose={() => {}}/>);
    expect(html).toContain("Copy the work code and unit exactly from the order.");
  });
  it("offers the site team's order lines to someone who may not open the whole order", async () => {
    const id = "01960000-0000-7000-8000-000000000001";
    const lines = { version: "site-order-lines.v1", environment: "synthetic_demo", realExternalActions: 0, jobId: id, workOrderId: id, revision: 1,
      lines: [{ position: 0, scopeItemId: id, clientLineReference: null, sorCode: "FENCE-01", description: "Fencing", unit: "m", quantity: "12" }] };
    const read = vi.fn(async (url: string) => url.endsWith("/order-lines") ? Response.json(lines) : new Response("{}", { status: 403 }));
    expect(await loadOrder(id, read as unknown as typeof fetch)).toEqual({ id: "", reference: "", lines: [{ code: "FENCE-01", unit: "m", quantity: "12" }] });
  });
  it("lists what was added in this visit", () => {
    const html = renderToStaticMarkup(<AddedList added={[{ kind: "issue", quantity: "12", unit: "m", code: "FENCE-01", reference: "Note 7", line: "1", date: "2026-12-20" }]}/>);
    expect(html).toContain("Sent to the job: 12 m of FENCE-01");
    expect(html).toContain("Note 7, line 1. 20 December");
  });
});
