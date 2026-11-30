// SQ-1000: 1,000+ ways to say a quote, checked against the one rule that matters most: the saved total is never
// wrong. Asking instead of pricing is allowed. A known money fault sits in baseline.v1.json with the finding it
// belongs to; any NEW money fault fails this suite, and so does a baseline entry nobody has triaged.
// After a reader fix: SQ1000_UPDATE=1 pnpm --filter @jobguard/ai exec vitest run src/redteam/saved-total
// removes the entries that are now safe and writes any new fault as "UNTRIAGED", which fails until a finding is named.
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { savedTotalCases, type SavedTotalCase } from "./cases.js";
import { judge, MONEY_FAULTS, saved, type Judgement, type Saved, type Verdict } from "./oracle.js";

const update = process.env.SQ1000_UPDATE === "1";
const fixtureUrl = new URL("./cases.v1.json", import.meta.url);
const baselineUrl = new URL("./baseline.v1.json", import.meta.url);
const reportUrl = process.env.SQ1000_REPORT ? new URL(`file://${process.env.SQ1000_REPORT}`) : null;
export const UNTRIAGED = "UNTRIAGED";
type Baseline = Record<string, { verdict: Verdict; finding: string }>;
const readJson = <T>(url: URL, fallback: T): T => { try { return JSON.parse(readFileSync(url, "utf8")) as T; } catch { return fallback; } };
const baseline = readJson<Baseline>(baselineUrl, {});
const results = new Map<string, Judgement & { item: SavedTotalCase; out: Saved }>();

describe("SQ-1000 saved-total corpus", () => {
  it("has at least 1,000 unique cases, a fresh committed fixture and a triaged baseline", () => {
    expect(savedTotalCases.length).toBeGreaterThanOrEqual(1000);
    expect(new Set(savedTotalCases.map(item => item.id)).size).toBe(savedTotalCases.length);
    expect(new Set(savedTotalCases.map(item => item.text)).size, "duplicate transcripts").toBe(savedTotalCases.length);
    const json = `${JSON.stringify(savedTotalCases, null, 1)}\n`;
    if (update) writeFileSync(fixtureUrl, json);
    else {
      expect(readFileSync(fixtureUrl, "utf8"), "cases.v1.json is stale: rerun with SQ1000_UPDATE=1").toBe(json);
      const untriaged = Object.entries(baseline).filter(([, entry]) => !/^(?:SQK|FZ)-\d{2}$/u.test(entry.finding ?? "")).map(([id]) => id);
      expect(untriaged, "baseline entries need a finding id (SQK-nn) before they are accepted").toEqual([]);
    }
  });

  for (const item of savedTotalCases) it(`${item.id} ${item.text.slice(0, 70)}`, async () => {
    const out = await saved(item.text), judged = judge(item, out);
    results.set(item.id, { ...judged, item, out });
    if (update) return;
    if (MONEY_FAULTS.includes(judged.verdict)) {
      expect(baseline[item.id]?.verdict, `${item.id} NEW money fault: ${judged.reasons.join("; ")} | saved ${JSON.stringify(out.lines)} offered ${JSON.stringify(out.offered)}`).toBe(judged.verdict);
    }
  });

  afterAll(() => {
    const all = [...results.values()];
    if (update && all.length === savedTotalCases.length) {
      const next: Baseline = {};
      for (const r of all) if (MONEY_FAULTS.includes(r.verdict))
        next[r.item.id] = { verdict: r.verdict, finding: baseline[r.item.id]?.verdict === r.verdict ? baseline[r.item.id]!.finding : UNTRIAGED };
      writeFileSync(baselineUrl, `${JSON.stringify(next, null, 1)}\n`);
    }
    const groups = [...new Set(all.map(r => r.item.group))];
    const count = (rows: typeof all, v: Verdict) => rows.filter(r => r.verdict === v).length;
    const table = ["SQ-1000 saved-total corpus", "Group | Cases | Exact | Asks | Refused | Lost | Wrong | Offered-wrong | Crash", "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:",
      ...[...groups, "ALL"].map(group => { const rows = group === "ALL" ? all : all.filter(r => r.item.group === group);
        return `${group} | ${rows.length} | ${count(rows, "exact")} | ${count(rows, "asks")} | ${count(rows, "refused")} | ${count(rows, "lost")} | ${count(rows, "wrong")} | ${count(rows, "offered-wrong")} | ${count(rows, "crash")}`; })];
    const fixed = all.filter(r => baseline[r.item.id] && !MONEY_FAULTS.includes(r.verdict)).map(r => r.item.id);
    if (fixed.length) table.push(`Now safe (${update ? "removed from" : "remove from"} baseline.v1.json): ${fixed.join(", ")}`);
    process.stdout.write(`${table.join("\n")}\n`);
    if (reportUrl) writeFileSync(reportUrl, JSON.stringify(all.map(r => ({ id: r.item.id, group: r.item.group, text: r.item.text, expected: r.item.lines, offeredOk: r.item.offered ?? [],
      verdict: r.verdict, warned: r.warned, reasons: r.reasons, roomMiss: r.roomMiss, saved: r.out.lines, offered: r.out.offered, questions: r.out.questions })), null, 1));
  });
});

describe("SQ-1000 oracle guards", () => {
  const item = (lines: SavedTotalCase["lines"], extra: Partial<SavedTotalCase> = {}): SavedTotalCase => ({ id: "guard", group: "guard", text: "guard", lines, ...extra });
  const row = (total: number | null, description = "Work") => ({ description, quantity: total === null ? null : "1", unitPricePence: total, total });
  const out = (lines: Saved["lines"], extra: Partial<Saved> = {}): Saved => ({ lines, questions: [], offered: [], rooms: [], ...extra });
  it("an unexpected exception is a crash, never an ask", () => {
    expect(judge(item([30000]), out([], { crash: "capture: TypeError: boom" })).verdict).toBe("crash");
  });
  it("a dropped job is wrong even when another row is open (script B without the tiling)", () => {
    const judged = judge(item([40000, 60000, 25500, 20000, null]), out([row(40000), row(60000), row(25500), row(null, "Paint the walls")]));
    expect(judged.verdict).toBe("wrong");
  });
  it("one open row that still holds two said amounts covers both", () => {
    expect(judge(item([15000, 20000]), out([row(null, "Fit a basin for £150 and a toilet for £200")])).verdict).toBe("asks");
  });
  it("an offer is checked by scope: £800 offered for the kitchen alone is wrong", () => {
    const judged = judge(item([60000, 20000], { offered: [{ room: null, pence: 80000 }] }), out([row(60000), row(20000)], { offered: [{ room: "Kitchen", pence: 80000 }] }));
    expect(judged.verdict).toBe("offered-wrong");
  });
  it("a said total never excuses a saved row of the same amount", () => {
    const judged = judge(item([60000], { offered: [{ room: "Kitchen", pence: 60000 }] }), out([row(60000), row(60000, "The kitchen total is")]));
    expect(judged.verdict).toBe("wrong");
  });
  it("a policy price without its question is wrong", () => {
    const policy = item([5000], { ask: "kept as the price for the whole line" });
    expect(judge(policy, out([row(5000)])).verdict).toBe("wrong");
    expect(judge(policy, out([row(5000)], { questions: ["Check “Fit two sockets”: £50 is kept as the price for the whole line, not for each."] })).verdict).toBe("exact");
  });
});
