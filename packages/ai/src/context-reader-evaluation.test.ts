import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contextReaderFloors, evaluateContextReader, formatContextReaderReport, loadContextReaderCases } from "./context-reader-evaluation.js";

const casesPath = fileURLToPath(new URL("../../../docs/fixtures/ai/spoken-quote-understanding/cases.v1.json", import.meta.url));

describe("V2-SQ-C eval gate: Reader A on the spoken-quote understanding set", () => {
  const cases = loadContextReaderCases(casesPath);
  it("holds the set the packet asks for", () => {
    expect(cases).toHaveLength(30);
    expect(cases.filter(item => item.unpunctuated).length).toBeGreaterThanOrEqual(8);
    expect(cases.filter(item => item.areaPrices.length).length).toBeGreaterThanOrEqual(5);
    expect(cases.filter(item => /make (?:that|it)|it's|same again|same as/iu.test(item.text)).length).toBeGreaterThanOrEqual(5);
    expect(new Set(cases.map(item => item.id)).size).toBe(30);
  });
  it("meets the merge floors: no wrong number, no invented work, rooms 85%, trades 80%", () => {
    const report = evaluateContextReader(cases);
    const text = formatContextReaderReport(report);
    if (process.env.CONTEXT_READER_REPORT) writeFileSync(process.env.CONTEXT_READER_REPORT, `${text}\n`);
    expect(contextReaderFloors(report), text).toEqual({ wrongNumbers: true, inventedWork: true, room: true, trade: true });
  });
});

const heldOutPath = fileURLToPath(new URL("../../../docs/fixtures/ai/spoken-quote-understanding/held-out.v1.json", import.meta.url));
describe("V2-SQ-C held-out set (planner-written): hard floor gated, rooms and trades reported", () => {
  it("keeps no wrong or invented number and invents no work", () => {
    const cases = loadContextReaderCases(heldOutPath);
    expect(cases).toHaveLength(10);
    const report = evaluateContextReader(cases);
    const text = formatContextReaderReport(report);
    if (process.env.CONTEXT_READER_HELD_OUT_REPORT) writeFileSync(process.env.CONTEXT_READER_HELD_OUT_REPORT, `${text}\n`);
    expect({ wrongNumbers: report.wrongNumbers, inventedWork: report.inventedWork }, text).toEqual({ wrongNumbers: 0, inventedWork: 0 });
  });
});

const heldOutTwoPath = fileURLToPath(new URL("../../../docs/fixtures/ai/spoken-quote-understanding/held-out-2.v1.json", import.meta.url));
describe("V2-SQ-C held-out set 2 (planner-written): hard floor gated, rooms and trades reported", () => {
  it("keeps no wrong or invented number and invents no work", () => {
    const cases = loadContextReaderCases(heldOutTwoPath);
    expect(cases).toHaveLength(10);
    const report = evaluateContextReader(cases);
    const text = formatContextReaderReport(report);
    if (process.env.CONTEXT_READER_HELD_OUT_2_REPORT) writeFileSync(process.env.CONTEXT_READER_HELD_OUT_2_REPORT, `${text}\n`);
    expect({ wrongNumbers: report.wrongNumbers, inventedWork: report.inventedWork }, text).toEqual({ wrongNumbers: 0, inventedWork: 0 });
  });
});

describe("RT-FIX-21 P2-10: a kept number is wrong with the wrong unit or basis", () => {
  const one = (text: string, line: Record<string, unknown>) => evaluateContextReader([{ id: "p2-10", text, lines: [{ words: "", room: ["Whole job", "Kitchen"],
    trade: [], quantity: null, unit: null, pence: null, basis: "none", ...line } as never], areaPrices: [], wholeJobPence: null, questions: [] }]);
  it("counts a per-item price recorded as a line price as wrong", () => {
    const report = one("Fit six doors at fifty pounds each.", { words: "fit six doors", quantity: "6", unit: "doors", pence: 5000, basis: "line" });
    expect(report.misses.some(miss => /WRONG price basis/u.test(miss))).toBe(true);
  });
  it("counts square metres recorded as metres as wrong", () => {
    const report = one("Tile the floor, 12 square metres at 60 pounds a metre.", { words: "tile the floor", quantity: "12", unit: "m", pence: 6000, basis: "per_unit" });
    expect(report.misses.some(miss => /WRONG unit/u.test(miss))).toBe(true);
  });
  it("accepts the same line with its own unit and basis", () => {
    const report = one("Tile the floor, 12 square metres at 60 pounds a metre.", { words: "tile the floor", quantity: "12", unit: "m²", pence: 6000, basis: "per_unit" });
    expect(report.misses.filter(miss => /WRONG/u.test(miss))).toEqual([]);
  });
});

it("RT-FIX-21 repair 1 (P2-12): a kept number without its stated unit is a missed number", () => {
  const report = evaluateContextReader([{ id: "p2-12", text: "Paint the walls for £300.", lines: [{ words: "paint the walls", room: ["Whole job"], trade: [], quantity: null,
    unit: "m²", pence: 30000, basis: "line" } as never], areaPrices: [], wholeJobPence: null, questions: [] }]);
  expect(report.misses.some(miss => /unit not kept/u.test(miss))).toBe(true);
});
