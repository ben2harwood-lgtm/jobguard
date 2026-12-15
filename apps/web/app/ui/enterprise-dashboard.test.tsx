import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { assembleEnterpriseDashboardReport, deriveBaseline, enterpriseSignals, projectStoredDashboardBilling } from "@jobguard/core";
import { BaselineView, DashboardView, EnterpriseDashboard, figureDigest, figurePageRequests, figurePageState, practiceTeamBindings } from "./enterprise-dashboard";
vi.stubGlobal("React", React);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const query = { version: "enterprise-dashboard-query.v1", from: "2026-01-01T00:00:00Z", until: "2027-01-01T00:00:00Z", dimension: "team", filters: {}, offset: 0, limit: 20 };
const facts = { version: "enterprise-dashboard-facts.v1", cutoff: "2026-10-28T00:00:00Z", extras: [{ jobId: id(1), extraId: id(2), canonicalExtraId: id(2), capturedAt: "2026-10-01T00:00:00Z", capturedSourceId: id(3), capturedValueSourceId: null, capturedValue: null, approved: null, steps: [], dimensions: { region: null, team: id(4), operative: id(5), client: id(6), contract: id(7) } }], closeouts: [], billing: { status: "held", prerequisite: "ENT-6B" } };
const row = { jobId: id(1), extraId: id(2), exportLineId: id(8), revisionId: id(9), runId: id(10), factId: id(11), inputHash: "a".repeat(64), lineId: "extra", billedNet: { numerator: "100", denominator: "1" }, creditedNet: { numerator: "0", denominator: "1" }, paidNet: { numerator: "1", denominator: "3" }, rejected: false, complete: false, allocations: [id(12)] };
// The database-aggregated (EP-F6) equivalent of `facts` under `query`: one unpriced captured extra in team 4.
const captured = { stage: "captured", jobId: id(1), extraIds: [id(2)], sourceIds: [id(3)], value: null, group: id(4) };
const capturedTotals = { captured: { count: 1, known: "0", unknownCount: 1 } };
const activityReport = () => assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1", cutoff: facts.cutoff, sourceHash: "b".repeat(64),
  totals: capturedTotals, groupCount: 1, groups: [{ id: id(4), totals: capturedTotals, contributions: [captured] }], contributions: [captured], drilldown: null }, query);
const signals = enterpriseSignals({ version: "enterprise-signal-facts.v1", extras: [], orderLines: [], billedVariations: [], closeouts: [], outlierPolicy: null });
it("renders exact billing with source/revision/allocation drill-down, partial-run warning, unknown capture and advisory labels", () => {
  const html = renderToStaticMarkup(<DashboardView activity={{ report: activityReport(), signals }} billing={projectStoredDashboardBilling(facts, query, [row])}/>);
  for (const text of ["1/3 pence", "Incomplete allocation runs", "unknown values 1", "Advisory only", "They do not prove a variation or fee entitlement.", id(1), id(2), id(8), id(9), id(10), id(11), id(12), "Methods and reproducibility"]) expect(html).toContain(text);
  expect(html).not.toMatch(/<button[^>]*>Approve/u); expect(html).not.toMatch(/<button[^>]*>Charge/u);
});
it("shows credited/reversed balances as zero from the stored read model, without reconstructing or adding stale figures", () => {
  const billing = projectStoredDashboardBilling(facts, query, [{ ...row, complete: true, creditedNet: row.billedNet, paidNet: { numerator: "0", denominator: "1" } }]);
  const html = renderToStaticMarkup(<DashboardView activity={{ report: activityReport(), signals }} billing={billing}/>);
  expect(html).toContain("paid: 0 extras · net £0.00"); expect(html).toContain("billed: 0 extras · net £0.00"); expect(html).not.toContain("1/3 pence");
});
it("renders baseline job/extra sums, exact ratios, incomplete values and reproducible method bindings", () => {
  const report = deriveBaseline({ version: "baseline-history.v1", environment: "synthetic_demo", sourceNamespace: "fictional", sourceBatchId: "batch-1", sourceRevision: "v1", startMonth: "2026-01", endMonthExclusive: "2026-07", teamIds: ["pilot", "rest"], jobs: [{ sourceJobId: "historical-job", teamId: "pilot", month: "2026-01", extras: [{ sourceExtraId: "historical-extra", sourceWorkId: "work", reportedNet: null }] }, { sourceJobId: "zero-extra-job", teamId: "rest", month: "2026-02", extras: [] }] }, { version: "baseline-cohorts.v1", pilotTeamIds: ["pilot"], restTeamIds: ["rest"] });
  const html = renderToStaticMarkup(<BaselineView baseline={{ report, content: JSON.stringify(report), format: "json" }}/>);
  for (const text of ["historical-job", "historical-extra", "zero-extra-job", "Unknown value", "incomplete", report.method.text, report.inputHash, report.outputHash]) expect(html).toContain(text);
});
it("starts empty and offers explicit scope/period, baseline bindings and comparison controls", () => {
  const html = renderToStaticMarkup(<EnterpriseDashboard/>);
  for (const text of ["Contractor dashboard", "Group by", "Filter ID", "Import history", "Stored batch ID", "Compare baseline"]) expect(html).toContain(text);
  expect(html).not.toContain("Billed variation without");
});

it("keeps the export format label separate from option text for exact accessible-name selection", () => {
  const html = renderToStaticMarkup(<EnterpriseDashboard/>);
  expect(html).toContain('<label for="baseline-output-format">Export format</label>');
  expect(html).toContain('<select id="baseline-output-format" name="outputFormat">');
  expect(html).not.toContain('<label>Export format <select');
});

it("displays the possible unmatched-variation advisory with fact/run citations and no commercial action", () => {
  const advisory = enterpriseSignals({ version: "enterprise-signal-facts.v1", extras: [], orderLines: [], billedVariations: [{ jobId: id(1), sourceId: id(30), sourceIds: [id(31)], kind: "variation", extraId: null }], closeouts: [], outlierPolicy: null });
  const report = activityReport(), billing = projectStoredDashboardBilling(facts, query, [row]);
  const before = JSON.stringify([report, billing]);
  const html = renderToStaticMarkup(<DashboardView activity={{ report, signals: advisory }} billing={billing}/>);
  for (const text of ["Possible billed variation without a Complete Works extra", "Advisory only", id(30), id(31), "They do not prove a variation or fee entitlement."]) expect(html).toContain(text);
  expect(html).not.toMatch(/<button[^>]*>(Approve|Charge|Price)/u);
  expect(JSON.stringify([report, billing])).toBe(before);
});

it("binds the first two practice teams in the given order", () => {
  const teams = [{ id: id(8), name: "First team" }, { id: id(3), name: "Second team" }, { id: id(4), name: "Third team" }];
  expect(practiceTeamBindings(teams)).toBe(`fictional-pilot=${id(8)}\nfictional-rest=${id(3)}`);
  expect(practiceTeamBindings(teams.slice(0, 1))).toBe("");
  expect(renderToStaticMarkup(<EnterpriseDashboard/>)).not.toContain("Use two practice teams");
});

it("gives each figure its own source pages: a partial group figure offers Next, and a requested page replaces only that figure's list", () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ ...captured, extraIds: [id(100 + i)], sourceIds: [id(200 + i)] }));
  const totals = { captured: { count: 21, known: "0", unknownCount: 21 } };
  const report = assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1", cutoff: facts.cutoff, sourceHash: "b".repeat(64), totals, groupCount: 1,
    groups: [{ id: id(4), totals, contributions: rows.slice(0, 20) }], contributions: rows, drilldown: null }, query);
  const billing = projectStoredDashboardBilling(facts, query, [row]), onPage = () => undefined;
  const first = renderToStaticMarkup(<DashboardView activity={{ report, signals }} billing={billing} onPage={onPage}/>);
  expect(first).toContain("Sources 1–20 of 21");
  expect(first).toMatch(/<button type="button">Next sources<\/button>/u);
  expect(first.split(`extras ${id(120)}`).length).toBe(2); // the 21st source: in the complete total, not the group's first page
  // Billing groups list their own sources, not a slice of the global first page.
  expect(first).toContain(`billed · job ${id(1)} · extra ${id(2)}`);
  const paged = renderToStaticMarkup(<DashboardView activity={{ report, signals }} billing={billing} onPage={onPage}
    drill={{ key: `activity|captured|${id(4)}`, offset: 20, total: 21, digest: "e".repeat(64), rows: [rows[20]] }}/>);
  expect(paged).toContain("Sources 21–21 of 21");
  expect(paged).toContain(`extras ${id(120)} · sources ${id(220)}`);
  expect(paged).toMatch(/<button type="button">Previous sources<\/button> <button type="button" disabled="">Next sources<\/button>/u);
  // The total's own list is unchanged by the group's page.
  expect(paged.split(`extras ${id(119)}`).length).toBe(2);
});

it("a page click re-reads both resources and replaces both reports, so a revoked team's figures leave the screen and the export (desktop review P1)", () => {
  // Every page click sends a full activity read and a full billing read; only the paged figure's resource carries the drill-down.
  const requests = figurePageRequests(query as never, { resource: "billing", stage: "paid" }, 200);
  expect(requests.map(r => r.resource)).toEqual(["activity", "billing"]);
  expect("drilldown" in requests[0]!.query).toBe(false);
  expect(requests[1]!.query).toMatchObject({ drilldown: { stage: "paid", offset: 200, limit: 200 } });
  // Before: two teams on screen. The supervisor then loses team 44 and pages a figure: the fresh reads hold team 4 only.
  const teamB = { ...captured, extraIds: [id(42)], sourceIds: [id(43)], group: id(44) }, twoTotals = { captured: { count: 2, known: "0", unknownCount: 2 } };
  const before = assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1", cutoff: facts.cutoff, sourceHash: "b".repeat(64), totals: twoTotals, groupCount: 2,
    groups: [{ id: id(4), totals: capturedTotals, contributions: [captured] }, { id: id(44), totals: capturedTotals, contributions: [teamB] }], contributions: [captured, teamB], drilldown: null }, query);
  const billing = projectStoredDashboardBilling(facts, query, [row]), onPage = () => undefined;
  expect(renderToStaticMarkup(<DashboardView activity={{ report: before, signals }} billing={billing} onPage={onPage}/>)).toContain(id(44));
  const after = assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1", cutoff: facts.cutoff, sourceHash: "d".repeat(64), totals: capturedTotals, groupCount: 1,
    groups: [{ id: id(4), totals: capturedTotals, contributions: [captured] }], contributions: [captured], drilldown: { total: 1, digest: "e".repeat(64), contributions: [captured] } },
    { ...query, drilldown: { stage: "captured", offset: 0, limit: 200 } });
  const state = figurePageState({ report: after, signals } as never, billing as never, { resource: "activity", stage: "captured" }, 0);
  expect(state.activity.report).toBe(after);
  const html = renderToStaticMarkup(<DashboardView activity={state.activity} billing={state.billing} drill={state.drill} onPage={onPage}/>);
  expect(html).not.toContain(id(44));
  expect(html).not.toContain(id(42));
});

it("restarts a figure's sources at the first page when the figure changed between pages, so no source is skipped (desktop review round 2 P1)", () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({ ...captured, extraIds: [id(100 + i)], sourceIds: [id(200 + i)] }));
  const make = (list: typeof rows, hash: string, drill: { total: number; digest: string; contributions: typeof rows } | null, offset = 0) => assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1",
    cutoff: facts.cutoff, sourceHash: hash.repeat(64), totals: { captured: { count: list.length, known: "0", unknownCount: list.length } }, groupCount: 1,
    groups: [{ id: id(4), totals: { captured: { count: list.length, known: "0", unknownCount: list.length } }, contributions: list.slice(0, 20) }], contributions: list, drilldown: drill },
    drill ? { ...query, drilldown: { stage: "captured", group: id(4), offset, limit: 200 } } : query);
  const billing = projectStoredDashboardBilling(facts, query, [row]), figure = { resource: "activity" as const, stage: "captured", group: id(4) };
  const shown = figureDigest({ report: make(rows, "b", null), signals } as never, billing as never, figure);
  // Unchanged figure: the requested page is shown.
  const same = figurePageState({ report: make(rows, "b", { total: 22, digest: "b".repeat(64), contributions: rows.slice(20) }, 20), signals } as never, billing as never, figure, 20, shown);
  expect(same.changed).toBe(false);
  expect(same.drill).toMatchObject({ offset: 20, total: 22 });
  // Source 1 was removed (a reversal) before Next: offset 20 of the remaining 21 would skip source 21, so the list restarts.
  const rest = rows.slice(1);
  const moved = figurePageState({ report: make(rest, "c", { total: 21, digest: "c".repeat(64), contributions: rest.slice(20) }, 20), signals } as never, billing as never, figure, 20, shown);
  expect(moved.changed).toBe(true);
  expect(moved.drill).toBeNull();
  const html = renderToStaticMarkup(<DashboardView activity={moved.activity} billing={moved.billing} drill={moved.drill} onPage={() => undefined}/>);
  expect(html).toContain("Sources 1–20 of 21");
  expect(html).toContain(`extras ${id(120)}`); // the source a stale offset would have skipped is on the first page again
  // Paging back to the first page never restarts.
  expect(figurePageState({ report: make(rest, "c", { total: 21, digest: "c".repeat(64), contributions: rest.slice(0, 20) }, 0), signals } as never, billing as never, figure, 0, shown).changed).toBe(false);
});

it("compares consecutive drill pages by the server digest of the figure's whole source list, so a change that keeps the total and first page still restarts (desktop round 3 P1)", () => {
  // 222 equal-value sources; the reader is on sources 21–220 of a group. Then source 100 is reversed and an equal source is added at the end:
  // the total (222) and the first page (sources 1–20) are unchanged, but offset 220 would now skip one source.
  const rows = Array.from({ length: 223 }, (_, i) => ({ ...captured, extraIds: [id(1000 + i)], sourceIds: [id(2000 + i)] }));
  const before = rows.slice(0, 222), after = [...rows.slice(0, 99), ...rows.slice(100)];
  const totals = (n: number) => ({ captured: { count: n, known: "0", unknownCount: n } });
  const make = (list: typeof rows, digest: string | null, offset: number) => assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1",
    cutoff: facts.cutoff, sourceHash: "b".repeat(64), totals: totals(list.length), groupCount: 1,
    groups: [{ id: id(4), totals: totals(list.length), contributions: list.slice(0, 20) }], contributions: list.slice(0, 200),
    drilldown: digest === null ? null : { total: list.length, digest, contributions: list.slice(offset, offset + 200) } },
    digest === null ? query : { ...query, drilldown: { stage: "captured", group: id(4), offset, limit: 200 } });
  const billing = projectStoredDashboardBilling(facts, query, [row]), figure = { resource: "activity" as const, stage: "captured", group: id(4) };
  const reading = figurePageState({ report: make(before, "1".repeat(64), 20), signals } as never, billing as never, figure, 20);
  expect(reading.drill).toMatchObject({ offset: 20, total: 222, digest: "1".repeat(64) });
  const shown = figureDigest(reading.activity, reading.billing, figure);
  expect(figureDigest({ report: make(after, null, 0), signals } as never, billing as never, figure)).toBe(shown); // the first-page check alone misses it
  const moved = figurePageState({ report: make(after, "2".repeat(64), 220), signals } as never, billing as never, figure, 220, shown, reading.drill!.digest);
  expect(moved.changed).toBe(true);
  expect(moved.drill).toBeNull();
  // The same list next time: the page is shown.
  const same = figurePageState({ report: make(before, "1".repeat(64), 220), signals } as never, billing as never, figure, 220, shown, reading.drill!.digest);
  expect(same.changed).toBe(false);
  expect(same.drill).toMatchObject({ offset: 220, total: 222 });
});

it("Previous back to the first source shows the figure's first page again, so Next, Previous, Next retraces the same pages (desktop round 3 P2)", () => {
  const figure = { resource: "activity" as const, stage: "captured", group: id(4) };
  const [firstPage] = figurePageRequests(query as never, figure, 0);
  expect("drilldown" in firstPage!.query).toBe(false);
  const report = assembleEnterpriseDashboardReport({ version: "enterprise-dashboard-aggregate.v1", cutoff: facts.cutoff, sourceHash: "b".repeat(64), totals: capturedTotals, groupCount: 1,
    groups: [{ id: id(4), totals: capturedTotals, contributions: [captured] }], contributions: [captured], drilldown: null }, query);
  const back = figurePageState({ report, signals } as never, projectStoredDashboardBilling(facts, query, [row]) as never, figure, 0, "shown", "1".repeat(64));
  expect(back).toMatchObject({ changed: false, drill: null });
});
