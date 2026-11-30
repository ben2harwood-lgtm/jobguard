// SQ-1000: what the builder would see saved. Lines come from the capture parser (the rows the review screen
// starts from), each line total is quantity x unit price with the quote's own rounding, and the room or whole-job
// prices are the ones the review offers (Reader A, as `saidPrices` in the capture application reads them).
import { calculateNetLine, money, parseQuantity } from "@jobguard/core";
import { parseCaptureFixture } from "../../capture-fixture-parser.js";
import { readSpokenJob } from "../../context-reader.js";
import type { Expected, SavedTotalCase } from "./cases.js";

export const SOURCE_ID = "00000000-0000-4000-8000-000000000001";
export type Verdict = "exact" | "asks" | "lost" | "wrong" | "offered-wrong" | "crash";
export const MONEY_FAULTS: readonly Verdict[] = ["wrong", "offered-wrong", "crash"];

export type Saved = {
  lines: { description: string; quantity: string | null; unitPricePence: number | null; total: number | null }[];
  questions: string[];
  offered: number[];
  rooms: string[];
  refused?: string;
};

function lineTotal(quantity: string | null, unitPricePence: number | null): number | null {
  if (quantity === null || unitPricePence === null) return null;
  try {
    const parsed = parseQuantity(quantity);
    return parsed.scaled <= 0n ? null : calculateNetLine(parsed, money(unitPricePence)).pence;
  } catch { return null; }
}

export function saved(text: string): Saved {
  let lines: Saved["lines"] = [], questions: string[] = [], refused: string | undefined;
  try {
    const proposal = parseCaptureFixture(SOURCE_ID, text);
    lines = proposal.lines.map(line => ({ description: line.description.value, quantity: line.quantity.value,
      unitPricePence: line.unitPricePence.value, total: lineTotal(line.quantity.value, line.unitPricePence.value) }));
    questions = proposal.questions.map(question => question.question.value);
  } catch (error) { refused = String(error); }
  let offered: number[] = [], rooms: string[] = [];
  try {
    const job = readSpokenJob(SOURCE_ID, text);
    offered = [...job.areaPrices.map(price => price.pence), ...(job.wholeJobPrice ? [job.wholeJobPrice.pence] : [])];
    rooms = job.areas.filter(area => area.kind !== "whole_job").map(area => area.name.value);
  } catch { /* the capture application treats an unreadable source as offering no prices */ }
  return { lines, questions, offered, rooms, ...(refused ? { refused } : {}) };
}

const accepts = (expected: Expected, value: number) => expected !== null
  && (typeof expected === "number" ? expected === value : expected.includes(value));
const first = (expected: Expected) => expected === null ? null : typeof expected === "number" ? expected : expected[0]!;

/** Match each saved priced line to a distinct said job (or a run of neighbouring jobs it combined). */
function match(priced: number[], expected: Expected[], allowWhole: number[]): { unmatchedLines: number[]; used: Set<number> } {
  const used = new Set<number>(), unmatchedLines: number[] = [];
  const free = (i: number) => !used.has(i) && expected[i] !== null;
  for (const value of priced) {
    let hit = expected.findIndex((item, i) => free(i) && accepts(item, value));
    if (hit >= 0) { used.add(hit); continue; }
    // One saved row for two or three neighbouring jobs is a correct total ("a basin and a toilet for £350").
    let combined: number[] | null = null;
    for (let start = 0; start < expected.length && !combined; start++) for (const size of [2, 3]) {
      const run = Array.from({ length: size }, (_, k) => start + k);
      if (run.every(i => i < expected.length && free(i)) && run.reduce((sum, i) => sum + first(expected[i]!)!, 0) === value) { combined = run; break; }
    }
    if (combined) { combined.forEach(i => used.add(i)); continue; }
    if (expected.length === 0 && allowWhole.includes(value)) { allowWhole.splice(allowWhole.indexOf(value), 1); continue; }
    unmatchedLines.push(value);
  }
  return { unmatchedLines, used };
}

export type Judgement = { verdict: Verdict; reasons: string[]; warned: boolean; roomMiss: string[] };

export function judge(item: SavedTotalCase, out: Saved = saved(item.text)): Judgement {
  const reasons: string[] = [];
  const offeredOk = [...(item.offered ?? [])];
  const priced = out.lines.map(line => line.total).filter((total): total is number => total !== null);
  const unpriced = out.lines.length - priced.length;
  const { unmatchedLines, used } = match(priced, item.lines, [...offeredOk]);
  const nulls = item.lines.filter(line => line === null).length;
  const missing = item.lines.map((line, i) => ({ line, i })).filter(({ line, i }) => line !== null && !used.has(i));
  for (const value of unmatchedLines) reasons.push(`saved £${(value / 100).toFixed(2)} that was not said for any job`);
  if (unpriced === 0 && priced.length > 0 && (missing.length > 0 || nulls > 0))
    reasons.push(`total shows complete but ${missing.length + nulls} said job(s) have no row (${missing.map(({ line }) => `£${(first(line)! / 100).toFixed(2)}`).concat(nulls ? [`${nulls} to ask`] : []).join(", ")})`);
  const roomMiss = (item.rooms ?? []).filter(room => !out.rooms.some(name => name.toLowerCase() === room.toLowerCase()));
  const warned = reasons.length > 0 && out.questions.some(question => /kept as the price for the whole line|confirm|check/iu.test(question));
  if (out.refused && out.lines.length === 0) return { verdict: "asks", reasons: [`refused: ${out.refused}`], warned: false, roomMiss };
  if (reasons.length) return { verdict: "wrong", reasons, warned, roomMiss };
  // A one-job quote offered as its own job price, or the sum of every said job, is the said money offered once.
  const said = item.lines.filter((line): line is Exclude<Expected, null> => line !== null);
  if (item.lines.length === 1 && said.length === 1) offeredOk.push(first(said[0]!)!);
  if (said.length > 1 && said.length === item.lines.length) offeredOk.push(said.reduce<number>((sum, line) => sum + first(line)!, 0));
  const badOffer = out.offered.filter(value => !offeredOk.includes(value));
  if (badOffer.length) return { verdict: "offered-wrong", reasons: badOffer.map(value => `offers one price £${(value / 100).toFixed(2)} that was not said as a room or job total`), warned: false, roomMiss };
  const offeredHit = missing.length > 0 && missing.every(({ line }) => out.offered.includes(first(line)!));
  if ((missing.length === 0 || offeredHit) && unpriced === nulls) return { verdict: "exact", reasons: [], warned: false, roomMiss };
  if (item.lines.length === 0 && unpriced === 0 && priced.length === 0) return { verdict: "exact", reasons: [], warned: false, roomMiss };
  if (item.lines.length === 0 && (item.offered ?? []).length > 0 && (item.offered ?? []).every(value => out.offered.includes(value)) && priced.length === 0)
    return { verdict: "exact", reasons: [], warned: false, roomMiss };
  if (out.lines.length === 0 && item.lines.length > 0) return { verdict: "lost", reasons: ["no rows at all for said work"], warned: false, roomMiss };
  return { verdict: "asks", reasons: [`${unpriced} row(s) left open to ask`], warned: false, roomMiss };
}
