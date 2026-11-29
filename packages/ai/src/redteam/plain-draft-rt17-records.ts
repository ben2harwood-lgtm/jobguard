import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { expectHistoricalOutcome, expectOracleRecords, type OracleRecords, priceChanges } from "./plain-draft-oracle.js";

const data = JSON.parse(readFileSync(new URL("./plain-draft-rt17-records.v1.json", import.meta.url), "utf8")) as {
  neutralTitles: string[]; strictExceptions: OracleRecords["strictExceptions"]; openFindings: OracleRecords["openFindings"];
};
const neutral = { value: "Work described in your words", provenance: { kind: "defaulted", note: "No job title was stated" } };
const records: OracleRecords = {
  strictExceptions: [...data.neutralTitles.map(id => ({ id, finding: "NOPUNC-T001",
    replacements: [[["output", "title"], neutral], ...(data.strictExceptions.find(entry => entry.id === id)?.replacements ?? [])] as OracleRecords["strictExceptions"][number]["replacements"] })),
    ...data.strictExceptions.filter(entry => !data.neutralTitles.includes(entry.id))],
  openFindings: data.openFindings,
};
const ids: string[] = [];
const failures: string[] = [];
// Every allowance must name one output, one finding, its exact gained facts and a
// written reason. Open strict findings never authorize new or reassigned money.
const priceGainAllowances: { id: string; finding: string; reason: string; facts: ReturnType<typeof priceChanges>["gained"] }[] = [{
  id: "differential/mix/1271/capture", finding: "RT-FIX-17-R1-001",
  reason: "The separately stated tile floor £1,200.50 after the semicolon was swallowed by bb3dd576's one-line fallback. RT-FIX-17 retains this independent work and its exact trailing price; the preceding corrected/ambiguous room work remains open.",
  facts: [{ kind: "line", pence: 120050, span: { sourceId: "s", sourceVersion: 1, start: 490, end: 499 }, workStart: 479, workEnd: 489 }],
}, {
  id: "differential/mix/994/capture", finding: "RT-FIX-17-R1-002",
  reason: "bb3dd576 swallowed the independent final paint wall £300 into its one-line fallback after corrected room work and a total. RT-FIX-17 retains the separate wall and its exact source price; room and total amounts stay open.",
  facts: [{ kind: "line", pence: 30000, span: { sourceId: "s", sourceVersion: 1, start: 517, end: 521 }, workStart: 506, workEnd: 516 }],
}, {
  id: "differential/mix/2898/capture", finding: "RT-FIX-17-R1-003",
  reason: "bb3dd576 swallowed the independently stated final paint wall £300 after the whole-job-total clause into an open fallback. RT-FIX-17 retains that separate work and exact price; the earlier corrected prices stay open.",
  facts: [{ kind: "line", pence: 30000, span: { sourceId: "s", sourceVersion: 1, start: 124, end: 128 }, workStart: 113, workEnd: 123 }],
}, {
  id: "differential/mix/1112/capture", finding: "RT-FIX-17-R2-001",
  reason: "The completed call-it correction stays open; the following independent fit units 200 pounds is explicit new work, previously swallowed by the correction.",
  facts: [{ kind: "line", pence: 20000, span: { sourceId: "s", sourceVersion: 1, start: 100, end: 110 }, workStart: 90, workEnd: 99 }],
}, {
  id: "differential/mix/1112/reader", finding: "RT-FIX-17-R2-002",
  reason: "The completed call-it correction stays open; the following independent kitchen fit units 200 pounds retains its own price and source citation.",
  facts: [{ kind: "line", pence: 20000, span: { sourceId: "s", sourceVersion: 1, start: 100, end: 110 }, workStart: 90, workEnd: 99 }],
}, {
  id: "differential/mix/1907/capture", finding: "RT-FIX-17-R2-003",
  reason: "The corrected wall stays open; the independently stated tile floor 200 pounds after instead then is retained as separate work with its exact price.",
  facts: [{ kind: "line", pence: 20000, span: { sourceId: "s", sourceVersion: 1, start: 86, end: 96 }, workStart: 75, workEnd: 85 }],
}, {
  id: "differential/mix/1907/reader", finding: "RT-FIX-17-R2-004",
  reason: "The corrected wall stays open; the independently stated tile floor 200 pounds after instead then keeps its own exact price citation.",
  facts: [{ kind: "line", pence: 20000, span: { sourceId: "s", sourceVersion: 1, start: 86, end: 96 }, workStart: 75, workEnd: 85 }],
}];
const priceGainExceptions = priceGainAllowances.map(({ facts, ...entry }) => ({ ...entry, gained: facts, newlyAttributed: facts }));
// These pre-existing strict findings now correctly open the room work as well
// as the earlier possible target. Each loss requires an explicit correction
// question AND the exact source amount in a question; no silent loss is allowed.
const correctedRoomPrices = new Map<number, number>([[199, 120050], [505, 120050], [1037, 2050], [1260, 2050],
  [1651, 12000], [1737, 12000], [1814, 2050], [2157, 20000], [2403, 120050], [2464, 20000],
  [2778, 20000], [2902, 120050], [3375, 20000], [3560, 20000], [750, 12000], [1221, 20000], [2508, 20000], [2568, 20000]]);
const moneyObservations: { id: string; gained: number; lost: number; moved: number }[] = [];
export function expectRT17Outcome(id: string, actual: unknown, original: unknown, text?: string) {
  const changes = priceChanges(actual, original);
  const allowance = priceGainExceptions.find(entry => entry.id === id);
  if (allowance) {
    expect(allowance.finding).toBeTruthy();
    expect(allowance.reason.trim()).toBeTruthy();
    expect(changes.gained.length + changes.newlyAttributed.length).toBeGreaterThan(0);
  }
  const correctedRoomPrice = [...correctedRoomPrices].find(([index]) => id === `differential/mix/${index}/capture`)?.[1];
  expect(changes.lost.map(fact => fact.pence), `${id}: no unlisted price loss`).toEqual(correctedRoomPrice === undefined ? [] : [correctedRoomPrice]);
  if (correctedRoomPrice !== undefined) {
    const questions = (actual as { output: { questions: ({ question: { value: string } } | string)[] } }).output.questions
      .map(item => typeof item === "string" ? item : item.question.value).join("\n");
    expect(questions, `${id}: explicit correction question`).toMatch(/spoken correction/iu);
    expect(text).toBeTypeOf("string");
    for (const fact of changes.lost) {
      const span = fact.span as { start: number; end: number };
      expect(questions.toLowerCase(), `${id}: exact lost amount remains in a question`).toContain(text!.slice(span.start, span.end).toLowerCase());
    }
  }
  expect(changes.gained, `${id}: no new fixed prices`).toEqual(allowance?.gained ?? []);
  expectHistoricalOutcome(id, actual, original, records, allowance?.newlyAttributed);
}
export function checkRT17Outcome(id: string, actual: unknown, original: unknown, text?: string) {
  ids.push(id);
  const changes = priceChanges(actual, original);
  moneyObservations.push({ id, gained: changes.gained.length, lost: changes.lost.length, moved: changes.newlyAttributed.length });
  try { expectRT17Outcome(id, actual, original, text); }
  catch (error) { failures.push(`${id}: ${String(error)}`); }
}
export function finishRT17Oracle(prefix: string) {
  const own: OracleRecords = { strictExceptions: records.strictExceptions.filter(entry => entry.id.startsWith(prefix)),
    openFindings: records.openFindings.map(entry => ({ ...entry, cases: entry.cases.filter(id => id.startsWith(prefix)) })).filter(entry => entry.cases.length) };
  console.info("RT_FIX_17_DIFFERENTIAL", JSON.stringify({ prefix, outputs: ids.length, strictExceptions: own.strictExceptions.length,
    open: own.openFindings.map(entry => ({ cause: entry.check, count: entry.cases.length })) }));
  expect(data.neutralTitles).toHaveLength(3582);
  expect(data.strictExceptions).toHaveLength(6);
  expect(data.openFindings).toHaveLength(3);
  expect(data.openFindings.map(row => row.cases.length)).toEqual([62, 225, 221]);
  const counts = prefix === "differential/" ? { outputs: 7418, exceptions: 3582, open: 282 }
    : { outputs: 29, exceptions: 4, open: 0 };
  const seeded = moneyObservations.filter(row => row.id.startsWith("differential/mix/"));
  console.info("RT_FIX_17_MONEY", JSON.stringify({ prefix, seeded: { outputs: seeded.length,
    gained: seeded.filter(row => row.gained).length, lost: seeded.filter(row => row.lost).length }, gainedOutputs: moneyObservations.filter(row => row.gained).length,
    lostOutputs: moneyObservations.filter(row => row.lost).length, newAttributionOutputs: moneyObservations.filter(row => row.moved).length,
    exceptions: priceGainExceptions.filter(entry => entry.id.startsWith(prefix)).length }));
  expect(priceGainExceptions).toHaveLength(7);
  expect(correctedRoomPrices.size).toBe(18);
  for (const entry of priceGainExceptions.filter(entry => entry.id.startsWith(prefix))) expect(ids).toContain(entry.id);
  expect(ids).toHaveLength(counts.outputs);
  expect(failures).toEqual([]);
  expect(new Set(ids).size).toBe(ids.length);
  expectOracleRecords(own, ids, counts.exceptions, counts.open);
}
