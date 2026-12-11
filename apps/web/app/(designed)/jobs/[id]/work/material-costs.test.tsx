import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MaterialCostView } from "@jobguard/api/workspace";
import { MaterialCostsFailed, MaterialCostsPanel, listOutOfDate, pounds } from "./material-costs";
import { expectedVersionFor, opening } from "./materials";

const gbp = (pence: number) => ({ schemaVersion: 1 as const, pence, currency: "GBP" as const });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base: MaterialCostView = { jobId: id(1), acceptedQuoteRevisionId: id(2), seeded: false, costs: [], unknown: [], totalCost: gbp(0) };
const seeded: MaterialCostView = { ...base, seeded: true, totalCost: gbp(15888),
  costs: [{ quoteLineId: id(3), scopeItemId: id(4), description: "Skirting", rateId: id(5), rateRevision: 1, name: "Pine skirting",
    costPerUnit: gbp(1099), sellPerUnit: gbp(1264), quantity: "12", unit: "length", cost: gbp(13188), seededLineKey: "from-quote" },
  { quoteLineId: id(6), scopeItemId: id(7), description: "Adhesive", rateId: id(8), rateRevision: 1, name: "Tile adhesive",
    costPerUnit: gbp(900), sellPerUnit: gbp(990), quantity: "3", unit: null, cost: gbp(2700), seededLineKey: null }],
  unknown: [{ quoteLineId: id(9), scopeItemId: id(10), description: "Fitting labour", reason: "not_material" }] };
const render = (view: MaterialCostView, problem: string | null = null) =>
  renderToStaticMarkup(<MaterialCostsPanel view={view} busy={false} problem={problem} onSeed={() => {}}/>);

beforeEach(() => { vi.stubGlobal("React", React); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("Q130 materials from the accepted quote", () => {
  it("Codex round 5: a costed material not added to the buying list says so, so it is never silently missing", () => {
    const html = render(seeded);
    expect(html).toContain("not added to your buying list, because Adhesive already had materials on it");
    expect(html).toContain("Check the list includes Tile adhesive.");
    expect(html.match(/not added to your buying list/gu)).toHaveLength(1);
  });
  it("Codex round 5: after a confirmed seed, a failed costs read never says the list is unchanged, and can read again", () => {
    const after = renderToStaticMarkup(<MaterialCostsFailed added onRetry={() => {}}/>);
    expect(after).toContain("The materials were added, but their costs could not load.");
    expect(after).not.toContain("unchanged");
    expect(after).toContain("Try again");
    expect(renderToStaticMarkup(<MaterialCostsFailed added={false} onRetry={() => {}}/>)).toContain("Your materials list is unchanged.");
  });
  it("Codex round 5: a form opened before a background refresh saves against the version it was opened on", () => {
    const line = { scopeItemId: id(4), lineKey: "from-quote", version: 3 };
    const editing = opening(line);
    // Another tab saved (version 4) and the list re-read: the old form still sends 3, so the server refuses it as stale.
    expect(expectedVersionFor(editing, { ...line, version: 4 })).toBe(3);
    expect(expectedVersionFor({ ...editing, stock: true }, { ...line, version: 4 })).toBe(3);
    // Another line, or no form open, uses that line's own version.
    expect(expectedVersionFor(editing, { ...line, lineKey: "other", version: 7 })).toBe(7);
    expect(expectedVersionFor(null, { ...line, version: 4 })).toBe(4);
  });
  it("Codex round 4: the buying list reads again when a read first sees a seed, from this tab or another", () => {
    // The first read never asks: the list loads itself.
    expect(listOutOfDate(undefined, seeded)).toBe(false);
    // Seeded since the last read (here after a press, or in another tab), or a new acceptance seeded: read again.
    expect(listOutOfDate(null, seeded)).toBe(true);
    expect(listOutOfDate(id(99), seeded)).toBe(true);
    // Nothing new: no extra read.
    expect(listOutOfDate(id(2), seeded)).toBe(false);
    expect(listOutOfDate(null, base)).toBe(false);
    expect(listOutOfDate(id(2), { ...base, acceptedQuoteRevisionId: null })).toBe(false);
  });
  it("shows nothing before a quote is accepted", () => {
    expect(render({ ...base, acceptedQuoteRevisionId: null })).toBe("");
  });
  it("offers one press to add the accepted quote's materials, with no amount shown yet", () => {
    const html = render(base);
    expect(html).toContain("Add materials from the accepted quote");
    expect(html).not.toMatch(/£/u);
  });
  it("shows each cost and the total penny-exact, and the lines it can't cost, never as zero", () => {
    const html = render(seeded);
    expect(html).toContain("Pine skirting · 12 length at £10.99 = £131.88");
    expect(html).toContain("Tile adhesive · 3 at £9.00 = £27.00");
    expect(html).toContain("Total cost: £158.88");
    expect(html).toContain("Fitting labour: it is labour or another item, not a material in your price book");
    expect(html).not.toContain("Add materials from the accepted quote");
    expect(html).not.toContain("£12.64");
  });
  it("Codex round 3: a material whose cost can't be told makes the total unknown, or a known-costs subtotal, never £0.00", () => {
    const ambiguous = { quoteLineId: id(11), scopeItemId: id(12), description: "Floor tiles", reason: "cost_ambiguous" as const };
    const none = render({ ...base, seeded: true, unknown: [ambiguous] });
    expect(none).toContain("Total cost: unknown");
    expect(none).not.toContain("£0.00");
    expect(none).not.toContain("No line on the accepted quote came from a material");
    const part = render({ ...seeded, unknown: [...seeded.unknown, ambiguous] });
    expect(part).toContain("Known costs so far: £158.88");
    expect(part).not.toContain("Total cost: £158.88");
    expect(part).toContain("Floor tiles: more than one cost in your book could have given this price");
  });
  it("formats pounds from whole pence exactly", () => {
    expect([pounds(0), pounds(5), pounds(123456789), pounds(-1050)]).toEqual(["£0.00", "£0.05", "£1,234,567.89", "-£10.50"]);
  });
});
