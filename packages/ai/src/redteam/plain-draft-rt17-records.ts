import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { expectHistoricalOutcome, expectOracleRecords, type OracleRecords } from "./plain-draft-oracle.js";

const data = JSON.parse(readFileSync(new URL("./plain-draft-rt17-records.v1.json", import.meta.url), "utf8")) as {
  neutralTitles: string[]; strictExceptions: OracleRecords["strictExceptions"]; openFindings: OracleRecords["openFindings"];
};
const neutral = { value: "Work described in your words", provenance: { kind: "defaulted", note: "No job title was stated" } };
const records: OracleRecords = {
  strictExceptions: [...data.neutralTitles.map(id => ({ id, finding: "NOPUNC-T001", replacements: [[["output", "title"], neutral]] as OracleRecords["strictExceptions"][number]["replacements"] })), ...data.strictExceptions],
  openFindings: data.openFindings,
};
const ids: string[] = [];
const failures: string[] = [];
export function checkRT17Outcome(id: string, actual: unknown, original: unknown) {
  ids.push(id);
  try { expectHistoricalOutcome(id, actual, original, records); }
  catch (error) { failures.push(`${id}: ${String(error)}`); }
}
export function finishRT17Oracle(prefix: string) {
  const own: OracleRecords = { strictExceptions: records.strictExceptions.filter(entry => entry.id.startsWith(prefix)),
    openFindings: records.openFindings.map(entry => ({ ...entry, cases: entry.cases.filter(id => id.startsWith(prefix)) })).filter(entry => entry.cases.length) };
  console.info("RT_FIX_17_DIFFERENTIAL", JSON.stringify({ prefix, outputs: ids.length, strictExceptions: own.strictExceptions.length,
    open: own.openFindings.map(entry => ({ cause: entry.check, count: entry.cases.length })) }));
  expect(data.neutralTitles).toHaveLength(3582);
  expect(data.strictExceptions).toHaveLength(0);
  expect(data.openFindings).toHaveLength(3);
  expect(data.openFindings.map(row => row.cases.length)).toEqual([184, 298, 329]);
  const counts = prefix === "differential/" ? { outputs: 7418, exceptions: 3578, open: 405 }
    : { outputs: 29, exceptions: 4, open: 0 };
  expect(ids).toHaveLength(counts.outputs);
  expect(failures).toEqual([]);
  expect(new Set(ids).size).toBe(ids.length);
  expectOracleRecords(own, ids, counts.exceptions, counts.open);
}
