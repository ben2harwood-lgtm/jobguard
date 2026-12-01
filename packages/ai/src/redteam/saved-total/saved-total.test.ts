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
/** A known fault is pinned to its verdict AND its reasons (the wrong amounts and the work), so a different money
 * error on the same transcript is a new fault that needs fresh triage. */
type Baseline = Record<string, { verdict: Verdict; finding: string; reasons: string[] }>;
const sameFault = (entry: Baseline[string] | undefined, judged: Judgement) => entry?.verdict === judged.verdict
  && JSON.stringify(entry.reasons) === JSON.stringify(judged.reasons);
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
      expect(sameFault(baseline[item.id], judged), `${item.id} NEW money fault (${judged.verdict}): ${judged.reasons.join("; ")} | saved ${JSON.stringify(out.lines)} offered ${JSON.stringify(out.offered)} | pinned ${JSON.stringify(baseline[item.id] ?? null)}`).toBe(true);
    }
  });

  afterAll(() => {
    const all = [...results.values()];
    if (update && all.length === savedTotalCases.length) {
      const next: Baseline = {};
      for (const r of all) if (MONEY_FAULTS.includes(r.verdict))
        next[r.item.id] = { verdict: r.verdict, finding: sameFault(baseline[r.item.id], r) ? baseline[r.item.id]!.finding : UNTRIAGED, reasons: r.reasons };
      writeFileSync(baselineUrl, `${JSON.stringify(next, null, 1)}\n`);
    }
    const groups = [...new Set(all.map(r => r.item.group))];
    const count = (rows: typeof all, v: Verdict) => rows.filter(r => r.verdict === v).length;
    const table = ["SQ-1000 saved-total corpus", "Group | Cases | Exact | Asks | Refused | Refused-unexpectedly | Lost | Wrong | Offered-wrong | Crash", "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:",
      ...[...groups, "ALL"].map(group => { const rows = group === "ALL" ? all : all.filter(r => r.item.group === group);
        return `${group} | ${rows.length} | ${count(rows, "exact")} | ${count(rows, "asks")} | ${count(rows, "refused")} | ${count(rows, "refused-unexpectedly")} | ${count(rows, "lost")} | ${count(rows, "wrong")} | ${count(rows, "offered-wrong")} | ${count(rows, "crash")}`; })];
    const fixed = all.filter(r => baseline[r.item.id] && !MONEY_FAULTS.includes(r.verdict)).map(r => r.item.id);
    if (fixed.length) table.push(`Now safe (${update ? "removed from" : "remove from"} baseline.v1.json): ${fixed.join(", ")}`);
    process.stdout.write(`${table.join("\n")}\n`);
    const verdicts: Verdict[] = ["exact", "asks", "refused", "refused-unexpectedly", "lost", "wrong", "offered-wrong", "crash"];
    if (verdicts.reduce((sum, v) => sum + count(all, v), 0) !== all.length) throw new Error("SQ-1000 summary: verdict columns do not add up to the cases");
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
    expect(judge(item([15000, 20000]), out([row(null, "Fit a basin for £150 and a toilet for £200")], { questions: ["Which price is for “Fit a basin for £150 and a toilet for £200”?"] })).verdict).toBe("asks");
  });
  it("an offer is checked by scope: £800 offered for the kitchen alone is wrong", () => {
    const judged = judge(item([60000, 20000], { offered: [{ room: null, pence: 80000 }] }), out([row(60000), row(20000)], { offered: [{ room: "Kitchen", pence: 80000 }] }));
    expect(judged.verdict).toBe("offered-wrong");
  });
  it("a said total never excuses a saved row of the same amount", () => {
    const judged = judge(item([60000], { offered: [{ room: "Kitchen", pence: 60000 }] }), out([row(60000), row(60000, "The kitchen total is")]));
    expect(judged.verdict).toBe("wrong");
  });
  it("a case that needs a question needs it even when the price is left open", () => {
    const policy = item([null], { ask: "for each or for all" });
    expect(judge(policy, out([row(null, "Fit two sockets")])).verdict).toBe("wrong");
    expect(judge(policy, out([row(null, "Fit two sockets")], { questions: ["Is £50 for each or for all of “Fit two sockets”?"] })).verdict).toBe("exact");
  });
  const kitchenBathroom = (extra: Partial<SavedTotalCase> = {}) => item([60000, 20000], { works: ["worktop", "floor"], ...extra });
  it("an offer never stands in for a missing saved row (£600 kitchen offer, only the £200 tiling saved)", () => {
    const judged = judge(kitchenBathroom({ offered: [{ room: "Kitchen", pence: 60000 }] }), out([row(20000, "Tile the floor")], { offered: [{ room: "Kitchen", pence: 60000 }] }));
    expect(judged.verdict).toBe("wrong");
  });
  it("a said total is not the work: one £800 'whole job' row or swapped prices are wrong; a row naming both jobs is right", () => {
    expect(judge(kitchenBathroom(), out([row(80000, "The whole job comes to")])).verdict).toBe("wrong");
    expect(judge(kitchenBathroom(), out([row(20000, "Fit a new worktop"), row(60000, "Tile the floor")])).verdict).toBe("wrong");
    expect(judge(kitchenBathroom(), out([row(80000, "Fit a new worktop and tile the floor")])).verdict).toBe("exact");
  });
  it("a question about something else never covers a dropped job", () => {
    const judged = judge(kitchenBathroom(), out([row(null, "Fit a new worktop")], { questions: ["You said “The whole job comes to £900”: check the total."] }));
    expect(judged.verdict).toBe("wrong");
    expect(judge(kitchenBathroom(), out([row(null, "Fit a new worktop"), row(null, "Tile the floor")], { questions: ["Confirm price: “Fit a new worktop”.", "Confirm price: “Tile the floor”."] })).verdict).toBe("asks");
  });
  it("a kept price with no quantity is a saved price, not an open one (£360 including VAT)", () => {
    const kept = { description: "Paint the walls", quantity: null, unitPricePence: 36000, total: null };
    expect(judge(item([null]), out([kept])).verdict).toBe("wrong");
    expect(judge(item([null]), out([row(null, "Paint the walls")], { questions: ["You said “Paint the walls for £360” including VAT. Confirm the price before VAT."] })).verdict).toBe("exact");
  });
  it("an each-price with the quantity open is open only while the reader asks how many", () => {
    const each = { description: "Fit twenty one radiators", quantity: null, unitPricePence: 25000, total: null };
    expect(judge(item([525000]), out([each])).verdict).toBe("wrong");
    expect(judge(item([525000], { rates: [25000] }), out([each], { questions: ["Confirm how many: “Fit twenty one radiators” is priced at £250 each."] })).verdict).toBe("asks");
  });
  it("a dropped job named only in a question still leaves an all-priced total short", () => {
    const judged = judge(kitchenBathroom(), out([row(60000, "Fit a new worktop")], { questions: ["You said “Tile the floor for £200”. Which work is this price for?"] }));
    expect(judged.verdict).toBe("wrong");
  });
  it("a kept each-price must be a said rate even while the count is asked (£25 kept for £250 each)", () => {
    const each = (pence: number) => ({ description: "Fit twenty one radiators", quantity: null, unitPricePence: pence, total: null });
    const ask = { questions: ["Confirm how many: “Fit twenty one radiators” is priced at £250 each."] };
    expect(judge(item([525000], { rates: [25000] }), out([each(2500)], ask)).verdict).toBe("wrong");
    expect(judge(item([525000], { rates: [25000] }), out([each(25000)], ask)).verdict).toBe("asks");
  });
  it("a room total over unpriced items never sits on one item (I-rooms-010)", () => {
    const roomTotal = item([null, null], { works: ["worktop", "sockets"], offered: [{ room: "Kitchen", pence: 85500 }] });
    expect(judge(roomTotal, out([row(85500, "Fit a new worktop")], { offered: [{ room: "Kitchen", pence: 85500 }] })).verdict).toBe("wrong");
    expect(judge(roomTotal, out([row(null, "Fit a new worktop"), row(null, "Fit three new sockets")], { offered: [{ room: "Kitchen", pence: 85500 }],
      questions: ["You said “The kitchen all in £855”. Add a price to each line, or put it on one line."] })).verdict).toBe("exact");
    expect(judge(roomTotal, out([row(null, "Fit a new worktop"), row(null, "Fit three new sockets")], { offered: [{ room: "Kitchen", pence: 85500 }],
      questions: ["You said “The kitchen all in £855”. That is a total, so it is not added as a line; check it against the rows."] })).verdict).toBe("exact");
  });
  it("a said total row never stands for the work (L-found-014), and repeated work keeps its said order (I-rooms-007)", () => {
    expect(judge(item([60000], { works: ["worktop"] }), out([row(60000, "The kitchen total is")])).verdict).toBe("wrong");
    const bedrooms = item([25000, 20000], { works: ["walls", "walls"] });
    const at = (total: number, start: number) => ({ ...row(total, "paint the walls"), at: start });
    expect(judge(bedrooms, out([at(20000, 13), at(25000, 63)])).verdict).toBe("wrong");
    expect(judge(bedrooms, out([at(25000, 13), at(20000, 63)])).verdict).toBe("exact");
  });
  it("a bad offer is in the reasons even when a row is already wrong, so a pinned row fault never hides it", () => {
    const judged = judge(item([30000], { works: ["carpet"] }), out([row(30000, "Lay a new carpet"), row(15000, "fit a new front door")], { offered: [{ room: null, pence: 15000 }] }));
    expect(judged.verdict).toBe("wrong");
    expect(judged.reasons.some(reason => /^offers £150\.00/u.test(reason))).toBe(true);
  });
  it("a VAT-inclusive price left open still needs its VAT question", () => {
    const vat = item([null], { ask: "VAT" });
    expect(judge(vat, out([row(null, "Paint the walls")])).verdict).toBe("wrong");
    expect(judge(vat, out([row(null, "Paint the walls")], { questions: ["You said “Paint the walls for £360” including VAT. Confirm the price before VAT."] })).verdict).toBe("exact");
    // The question may quote only the amount: it is about the row whose stretch of the transcript holds that amount.
    const said = item([null], { ask: "VAT", text: "Paint the walls for £360 inc VAT." });
    expect(judge(said, out([{ ...row(null, "Paint the walls"), at: 0 }], { questions: ["You said “£360” including VAT. Confirm the price before VAT."] })).verdict).toBe("exact");
  });
  it("no rows at all for said work fails (an empty quote is never safe)", () => {
    expect(MONEY_FAULTS).toContain("lost");
    expect(judge(item([30000]), out([])).verdict).toBe("lost");
  });
  it("a question never stands in for a dropped row, even beside another open row", () => {
    const judged = judge(kitchenBathroom(), out([row(null, "Fit a new worktop for £600")], { questions: ["You said “Fit a new worktop for £600”. Confirm the price.", "You said “Tile the floor for £200”. Which work is this price for?"] }));
    expect(judged.verdict).toBe("wrong");
  });
  it("a kept each-price must be the rate said for that work (£50 on sockets when doors were £50 each)", () => {
    const two = item([25500, 10000], { works: ["sockets", "doors"], rates: [8500, 5000] });
    const each = (description: string, pence: number) => ({ description, quantity: null, unitPricePence: pence, total: null });
    const ask = (description: string) => `Confirm how many: “${description}” is priced each.`;
    expect(judge(two, out([each("Fit three sockets", 5000), each("Hang two doors", 8500)], { questions: [ask("Fit three sockets"), ask("Hang two doors")] })).verdict).toBe("wrong");
    expect(judge(two, out([each("Fit three sockets", 8500), each("Hang two doors", 5000)], { questions: [ask("Fit three sockets"), ask("Hang two doors")] })).verdict).toBe("asks");
  });
  it("an open price needs a question about it: an open £600 row or a to-ask row with no question is wrong", () => {
    expect(judge(item([60000]), out([row(null, "Fit a new worktop")], { questions: ["Confirm disposal and waste allowance"] })).verdict).toBe("wrong");
    expect(judge(item([null]), out([row(null, "Paint the walls")])).verdict).toBe("wrong");
    expect(judge(item([60000]), out([row(null, "Fit a new worktop")], { questions: ["Confirm price: “Fit a new worktop for six hundred”."] })).verdict).toBe("asks");
  });
  it("a refusal fails unless the case expects that refusal", () => {
    const refused = out([], { refused: "AiGatewayError: invalid_citation" });
    expect(judge(item([30000]), refused).verdict).toBe("refused-unexpectedly");
    expect(judge(item([30000], { refuse: "invalid_citation" }), refused).verdict).toBe("refused");
  });
});
