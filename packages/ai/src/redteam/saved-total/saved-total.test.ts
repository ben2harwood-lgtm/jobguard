// SQ-1000: 1,000+ ways to say a quote, checked against the one rule that matters most: the saved total is never
// wrong. Asking instead of pricing is allowed; a known money fault is listed in baseline.v1.json with the
// finding it belongs to, and any NEW money fault fails this suite. Improvements are reported, never failed.
// Refresh the fixture and baseline with: SQ1000_UPDATE=1 pnpm --filter @jobguard/ai exec vitest run src/redteam/saved-total
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { savedTotalCases, type SavedTotalCase } from "./cases.js";
import { judge, MONEY_FAULTS, saved, type Verdict } from "./oracle.js";

const update = process.env.SQ1000_UPDATE === "1";
const fixtureUrl = new URL("./cases.v1.json", import.meta.url);
const baselineUrl = new URL("./baseline.v1.json", import.meta.url);
const reportUrl = process.env.SQ1000_REPORT ? new URL(`file://${process.env.SQ1000_REPORT}`) : null;
type Baseline = Record<string, { verdict: Verdict; finding?: string }>;
const readJson = <T>(url: URL, fallback: T): T => { try { return JSON.parse(readFileSync(url, "utf8")) as T; } catch { return fallback; } };
const baseline = readJson<Baseline>(baselineUrl, {});
const results = new Map<string, ReturnType<typeof judge> & { item: SavedTotalCase; out: ReturnType<typeof saved> }>();

describe("SQ-1000 saved-total corpus", () => {
  it("has at least 1,000 unique cases and the committed fixture matches the generator", () => {
    expect(savedTotalCases.length).toBeGreaterThanOrEqual(1000);
    expect(new Set(savedTotalCases.map(item => item.id)).size).toBe(savedTotalCases.length);
    expect(new Set(savedTotalCases.map(item => item.text)).size, "duplicate transcripts").toBe(savedTotalCases.length);
    const json = `${JSON.stringify(savedTotalCases, null, 1)}\n`;
    if (update) writeFileSync(fixtureUrl, json);
    else expect(readFileSync(fixtureUrl, "utf8"), "cases.v1.json is stale: rerun with SQ1000_UPDATE=1").toBe(json);
  });

  for (const item of savedTotalCases) it(`${item.id} ${item.text.slice(0, 70)}`, () => {
    const out = saved(item.text), judged = judge(item, out);
    results.set(item.id, { ...judged, item, out });
    if (update) return;
    const known = baseline[item.id];
    if (MONEY_FAULTS.includes(judged.verdict)) {
      expect(known?.verdict, `${item.id} NEW money fault: ${judged.reasons.join("; ")} | saved ${JSON.stringify(out.lines)} offered ${JSON.stringify(out.offered)}`).toBe(judged.verdict);
    }
  });

  afterAll(() => {
    const all = [...results.values()];
    if (update) {
      const next: Baseline = {};
      for (const r of all) if (MONEY_FAULTS.includes(r.verdict)) next[r.item.id] = { verdict: r.verdict, ...(baseline[r.item.id]?.finding ? { finding: baseline[r.item.id]!.finding } : {}) };
      writeFileSync(baselineUrl, `${JSON.stringify(next, null, 1)}\n`);
    }
    const groups = [...new Set(all.map(r => r.item.group))];
    const count = (rows: typeof all, v: Verdict) => rows.filter(r => r.verdict === v).length;
    const table = ["SQ-1000 saved-total corpus", "Group | Cases | Exact | Asks | Lost | Wrong | Offered-wrong | Crash", "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---:",
      ...[...groups, "ALL"].map(group => { const rows = group === "ALL" ? all : all.filter(r => r.item.group === group);
        return `${group} | ${rows.length} | ${count(rows, "exact")} | ${count(rows, "asks")} | ${count(rows, "lost")} | ${count(rows, "wrong")} | ${count(rows, "offered-wrong")} | ${count(rows, "crash")}`; })];
    const fixed = all.filter(r => baseline[r.item.id] && !MONEY_FAULTS.includes(r.verdict)).map(r => r.item.id);
    if (fixed.length) table.push(`Now safe (remove from baseline.v1.json): ${fixed.join(", ")}`);
    process.stdout.write(`${table.join("\n")}\n`);
    if (reportUrl) writeFileSync(reportUrl, JSON.stringify(all.map(r => ({ id: r.item.id, group: r.item.group, text: r.item.text, expected: r.item.lines, offeredOk: r.item.offered ?? [],
      verdict: r.verdict, warned: r.warned, reasons: r.reasons, roomMiss: r.roomMiss, saved: r.out.lines, offered: r.out.offered, questions: r.out.questions })), null, 1));
  });
});
