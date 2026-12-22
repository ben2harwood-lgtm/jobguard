import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { adjusted, changes, counted, lineRows, WorkOrderView } from "./screen";

vi.stubGlobal("React", React);
const line = (id: string, quantity: string, netPence: number) => ({ position: 0, scopeItemId: id, clientLineReference: null, sorCode: `CODE-${id}`, unit: "m", quantity, ratePence: 1000, netPence, origin: "client_instruction" as const });
const revision = (number: number, lines: ReturnType<typeof line>[], diff: Partial<Record<"added" | "removed" | "changed" | "fields", string[]>>) => ({
  id: `r${number}`, revision: number, status: "ordered" as const, issuedOn: "2026-12-01", dueOn: null, priority: "routine" as const, netTotalPence: 5000,
  batchId: "b", rowNumber: 2, createdAt: "2026-12-01T09:00:00Z", team: null, operativeCount: 0, diff: { fields: [], added: [], removed: [], changed: [], ...diff }, lines });
const view = { version: "work-order-revisions.v1" as const, environment: "synthetic_demo" as const, realExternalActions: 0 as const, workOrderId: "w", reference: "WO-1", jobId: "j",
  jobStatus: "live", currentRevision: 2, revisions: [revision(1, [line("a", "1", 1000), line("b", "2", 2000)], { added: ["a", "b"] }),
    revision(2, [line("a", "3", 3000), line("c", "1", 1000)], { added: ["c"], removed: ["b"], changed: ["a"], fields: ["priority"] })] };

describe("one work order in the office", () => {
  it("says what each line was before, what was added and what was cancelled", () => {
    expect(lineRows(view, { a: "Replace gutter" }).map(row => [row.title, row.note, row.gone])).toEqual([
      ["Replace gutter", "Changed in version 2. Was 1 m, rate £10.00", false],
      ["CODE-c", "Added in version 2", false],
      ["CODE-b", "Cancelled in version 2", true],
    ]);
    expect(changes(view)[0]).toEqual({ revision: 2, words: "priority changed, one line added, one line cancelled, one line changed." });
  });
  it("shows the total before VAT, claims no check results and keeps the identities folded away", () => {
    const html = renderToStaticMarkup(<WorkOrderView view={view} client="Northside Homes" names={{}}/>);
    expect(html.replace(/<[^>]+>/gu, "")).toContain("Order WO-1");
    for (const words of ["For Northside Homes", "Total before VAT", "£50.00", "Checks on this job"]) expect(html).toContain(words);
    expect(html).not.toContain("All fine");
    expect(html).not.toMatch(/<details[^>]* open/u);
  });
  it("drops \"each\", counts rooms and only mentions an adjustment when the amounts show one", () => {
    expect([counted("1", "each"), counted("2", "room"), counted("1", "room"), counted("3", "m")]).toEqual(["1", "2 rooms", "1 room", "3 m"]);
    expect(adjusted([line("a", "2", 2000)])).toBe(false);
    expect(adjusted([line("a", "2", 1930)])).toBe(true);
  });
  it("shows a cancelled order as cancelled all the way down", () => {
    const cancelled = { ...view, revisions: [view.revisions[0]!, { ...view.revisions[1]!, status: "cancelled" as const, diff: { fields: ["status"], added: [], removed: [], changed: [] } }] };
    const html = renderToStaticMarkup(<WorkOrderView view={cancelled} client={null} names={{}}/>);
    for (const words of ["Total before it was cancelled", "The job is still open", "cancelled the order.", "the job can’t be finished."]) expect(html).toContain(words);
    expect(html).not.toContain("possible-extras\"><span><strong>Finish this job");
    expect(html).not.toContain("status changed");
  });
});
